import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { byDay, localDay, type UsageAnalytics, type UsageFact } from '../../shared/usage-analytics.js';
import { TOKEN_KEEP_DAYS, dayOf } from '../../shared/usage-tokens.js';
import { loadReadOnlySqlite } from '../agents/native-worktree.js';
import { homeDir } from '../providers/common.js';
import { modelId, nativeKey, projectLookup, usageId, type Attribution, type ActionStamp } from './usage-evidence.js';

type Snapshot = NonNullable<UsageAnalytics['openCodeHistory']> & { facts: UsageFact[] };
const empty = (status: Snapshot['status']): Snapshot => ({ facts: [], status, skipped: 0 });
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e12;
const maxRows = 24000;

export function openCodeFile() {
  const root = process.env.XDG_DATA_HOME || path.join(homeDir(), '.local', 'share');
  return path.join(root, 'opencode', 'opencode.db');
}

/** Only the owner analytics route requests this supplemental snapshot. Never select chat
 * text, tools, account fields or arbitrary JSON. Unsupported schemas leave the regular
 * managed ledger intact. No additional watchers, provider requests or startup scans. */
export async function readOpenCode(file: string, source: Attribution, now: number, paused: () => boolean): Promise<Snapshot> {
  if (paused() || !path.isAbsolute(file)) return empty('unavailable');
  try {
    const st = await fs.promises.lstat(file);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 1024 ** 3 ||
        path.relative(path.resolve(file), await fs.promises.realpath(file))) return empty('unavailable');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const side = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
      if (side && (!side.isFile() || side.isSymbolicLink() || side.nlink !== 1)) return empty('unavailable');
    }
    const sql = loadReadOnlySqlite();
    if (!sql || paused()) return empty('unavailable');
    const db = new sql.DatabaseSync(file, { readOnly: true, allowExtension: false });
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=20');
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('session_message','session_v2','message','session')").all().map(r => r.name));
      const v2 = tables.has('session_message') && tables.has('session_v2');
      if (!v2 && !(tables.has('session') && tables.has('message'))) return empty('unavailable');
      const messages = v2 ? 'session_message' : 'message', sessions = v2 ? 'session_v2' : 'session';
      const role = v2 ? 'm.type' : "json_extract(m.data, '$.role')";
      const stmt = db.prepare(`SELECT m.session_id AS sid, m.time_created AS at, s.directory AS folder,
        coalesce(json_extract(m.data,'$.model.id'),json_extract(m.data,'$.modelID')) AS model,
        json_extract(m.data,'$.tokens.input') AS fresh, json_extract(m.data,'$.tokens.output') AS generated,
        json_extract(m.data,'$.tokens.total') AS reported, json_extract(m.data,'$.tokens.reasoning') AS reasoning, json_extract(m.data,'$.tokens.cache.read') AS cached,
        json_extract(m.data,'$.tokens.cache.write') AS written
        FROM ${messages} m JOIN ${sessions} s ON s.id=m.session_id
        WHERE m.time_created BETWEEN ? AND ? AND json_valid(m.data) AND ${role}='assistant'
        ORDER BY m.rowid DESC LIMIT ?`);
      const project = projectLookup(source), answer = empty('ready');
      const from = Date.parse(localDay(now, 1 - TOKEN_KEEP_DAYS) + 'T00:00:00');
      let seen = 0;
      for (const r of stmt.iterate(from, now, maxRows + 1)) {
        if (++seen > maxRows) { answer.status = 'partial'; break; }
        if (seen % 128 === 0) { await setImmediate(); if (paused()) return empty('unavailable'); }
        const id = usageId(r.sid), at = r.at, input = r.fresh, generated = r.generated;
        if (!id || typeof at !== 'number' || !Number.isSafeInteger(at) || !valid(input) || !valid(generated) ||
            ![r.cached, r.written, r.reasoning].every(n => n === null || valid(n))) {
          answer.status = 'partial'; answer.skipped++; continue;
        }
        const cacheRead = valid(r.cached) ? r.cached : undefined, cacheWrite = valid(r.written) ? r.written : undefined;
        const reasoning = valid(r.reasoning) ? r.reasoning : undefined;
        const base = input + generated + (cacheRead ?? 0) + (cacheWrite ?? 0);
        // Native split counters normally exclude reasoning from output. Respect a
        // total that proves it is already included. Quarantine inconsistent totals.
        const total = r.reported ?? (base + (reasoning ?? 0));
        if (!valid(total) || (total !== base && total !== base + (reasoning ?? 0)) ||
            (total === base && (reasoning ?? 0) > generated)) {
          answer.status = 'partial'; answer.skipped++; continue;
        }
        const output = generated + (total - base);
        answer.facts.push({ day: dayOf(at), hour: new Date(at).getHours(), origin: 'external', runtime: 'opencode',
          projectId: project(r.folder), sessionId: nativeKey('opencode', id), model: modelId(r.model), turns: 0, counted: 1,
          input, output, reasoning, cacheRead, cacheWrite, total });
      }
      return answer;
    } finally { db.close(); }
  } catch (e) {
    return empty((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable');
  }
}

/** A linked session is already owned by managed accounting. When an older observation
 * has no native link, reserve each day it covers. OpenCode dates replies at creation,
 * while managed accounting dates them at completion. */
export function poolOpenCode(data: UsageAnalytics, snapshot: Snapshot, source: Attribution, actions: readonly ActionStamp[]) {
  poolHistory(data, snapshot, source, actions, 'opencode');
}

export function poolHistory(data: UsageAnalytics, snapshot: Snapshot & { missing?: number }, source: Attribution, actions: readonly ActionStamp[], runtime: 'opencode' | 'antigravity') {
  const linked = new Set<string>(), unknownDays = new Set<string>();
  let historyDays: Set<string> | undefined;
  for (const s of source.sessions ?? []) if (s.provider === runtime && s.binding.nativeId) linked.add(nativeKey(runtime, s.binding.nativeId));
  for (const a of actions) if (a.runtime === runtime) {
    if (a.native) linked.add(a.native);
    else {
      unknownDays.add(a.day);
      if (a.start === undefined || a.start >= a.end) continue;
      const startDay = dayOf(a.start);
      if (startDay === a.day) continue;
      // Bound the scan to dates in this snapshot even if an old stamp spans years.
      historyDays ??= new Set(snapshot.facts.map(f => f.day));
      for (const day of historyDays) if (day >= startDay && day < a.day) unknownDays.add(day);
    }
  }
  for (const f of data.facts) if (f.runtime === runtime && f.legacy) unknownDays.add(f.day);
  let skipped = snapshot.skipped;
  const facts = snapshot.facts.filter(f => {
    if (!f.sessionId || linked.has(f.sessionId) || unknownDays.has(f.day)) { skipped += f.counted; return false; }
    return true;
  });
  if (runtime === 'antigravity') data.antigravityHistory = { status: snapshot.status, skipped, missing: snapshot.missing ?? 0 };
  else data.openCodeHistory = { status: snapshot.status, skipped };
  if (facts.length) {
    data.facts = data.facts.concat(facts);
    data.report = { ...data.report, rows: byDay(data.facts) };
  }
}
