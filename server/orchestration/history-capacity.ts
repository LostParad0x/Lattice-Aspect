import fs from 'node:fs';
import path from 'node:path';

export const HISTORY_BYTES = 512_000_000;
export const HISTORY_FILES = 60_000;
export const TURN_RESERVE_BYTES = 8_000_000;
export const TURN_RESERVE_FILES = 128;
export const MAINTENANCE_RESERVE_BYTES = 128_000_000;
const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));

/** An asynchronous census starts at load, never a synchronous first-send directory walk. The store lock
 * excludes other writers. Writes during a census update the same map, so they are not counted twice. */
export class HistoryCapacity {
  private files = new Map<string, number>();
  private reservations = new Set<string>();
  private census?: Promise<void>;
  private ready = false;
  private failedAt = 0;
  private total = 0;
  constructor(readonly dir: string) {}
  record(file: string, bytes: number) { this.total += bytes - (this.files.get(file) ?? 0); this.files.set(file, bytes); }
  forget(file: string) { this.total -= this.files.get(file) ?? 0; this.files.delete(file); }
  start(): Promise<void> {
    if (this.census) return this.census;
    if (this.failedAt && Date.now() - this.failedAt < 60_000) return Promise.reject(new Error('History inventory is unavailable; retry after the bounded inventory backoff or restart after offline inspection.'));
    this.census = (async () => {
      for (const name of ['', 'payloads', 'actions', 'action-ids', '..']) {
        const dir = path.join(this.dir, name);
        let handle: fs.Dir;
        try { handle = await fs.promises.opendir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        let n = 0;
        for await (const entry of handle) {
          if (name === '..' && !/^state\.json\.(?:unreadable-|tmp-|pre-import-|v\d+\.bak)/.test(entry.name)) continue;
          if (!name && entry.isDirectory() && ['payloads', 'actions', 'action-ids'].includes(entry.name)) continue;
          if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Unexpected managed history entry; preserve the data folder for copy recovery.');
          const file = path.join(dir, entry.name);
          // Journals have their own strict byte envelope. Transient/forensic files share the payload budget.
          if (entry.name !== 'events.jsonl') {
            let stat: fs.Stats;
            try { stat = await fs.promises.lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.forget(file); continue; } throw error; }
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Managed history changed during inventory.');
            if (!this.files.has(file)) this.record(file, stat.size);
          }
          if (++n % 64 === 0) await yieldTurn();
          if (this.files.size > HISTORY_FILES + 1024) throw new Error('Managed history inventory exceeds its finite recovery bound.');
        }
      }
      this.ready = true;
    })();
    // An unavailable inventory is reported at admission; it is never an unhandled startup rejection.
    const pending = this.census;
    void pending.catch(() => { this.failedAt = Date.now(); this.ready = false; if (this.census === pending) this.census = undefined; });
    return this.census;
  }
  snapshot() { return { ready: this.ready, bytes: this.total, files: this.files.size, reservedTurns: this.reservations.size }; }
  assertAdmission(extraTurns = 1) {
    if (!this.ready) throw Object.assign(new Error('History inventory is still loading; retry admission when it is ready.'), { code: 'UNAVAILABLE' });
    const turns = this.reservations.size + extraTurns;
    // A cancelled incremental generation can overlap the synchronous pressure replacement until its next yield.
    // Reserve both bounded 48 MB windows plus framing/metadata, independently of each admitted turn's evidence.
    if (this.total + MAINTENANCE_RESERVE_BYTES + turns * TURN_RESERVE_BYTES > HISTORY_BYTES || this.files.size + 64 + turns * TURN_RESERVE_FILES > HISTORY_FILES) throw Object.assign(new Error('Retained history has insufficient reserved space for another turn, final evidence and journal maintenance. No work was submitted. Copy recovery preserves this finite archive and does not reduce its capacity use. Keep this folder intact for exact retries and recovery; follow the documented offline retirement workflow for a deliberately separate workspace. Existing safety controls remain available.'), { code: 'UNAVAILABLE' });
  }
  reserve(id: string) { if (!this.reservations.has(id)) { this.assertAdmission(); this.reservations.add(id); } }
  release(id: string) { this.reservations.delete(id); }
  assertWrite(file: string, bytes: number) {
    if (this.total - (this.files.get(file) ?? 0) + bytes > HISTORY_BYTES || !this.files.has(file) && this.files.size >= HISTORY_FILES) throw new Error('Essential history persistence capacity is exhausted. Preserve the complete data folder for offline recovery; do not remove individual records.');
  }
  entries() { return this.files.entries(); }
}

/** Reference discovery is bounded and streaming. It includes current/backup/migration/recovery snapshots,
 * all archived action projections and the outbox archive. An unreadable root aborts reclamation. */
export async function referencedPayloads(files: string[], live: unknown): Promise<Set<string>> {
  const refs = new Set<string>();
  const collect = (text: string) => { for (const match of text.matchAll(/"(?:payloadRef|contextRef|dispatchRef)"\s*:\s*"([a-f0-9]{64})"/g)) refs.add(match[1]!); };
  collect(JSON.stringify(live));
  let total = 0;
  for (const file of files) {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > 512_000_000 || (total += stat.size) > 1_024_000_000) throw new Error('Reference roots exceed the finite maintenance bound; no payloads were reclaimed.');
    if (!file.endsWith('.jsonl')) {
      if (stat.size > 32_000_000) throw new Error('A snapshot reference root exceeds the maintenance parser bound; no payloads were reclaimed.');
      // A snapshot (state.json, its .bak copies, an archived action) is read in one synchronous call (send speed,
      // 2026-11-12): read asynchronously its handle stayed open across turns of the event loop, and a state.json write in
      // between (a rename over it, or the copy to its .bak) failed with EPERM on Windows, its retries holding the very loop
      // that would have closed the reader, which sealed execution. Maintenance now runs beside sends, so it may not hold one.
      const text = fs.readFileSync(file, 'utf8');
      JSON.parse(text); collect(text);
      await yieldTurn();
      continue;
    }
    let tail = '';
    for await (const data of fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 })) { const text = tail + data; collect(text); tail = text.slice(-256); }
    await yieldTurn();
  }
  return refs;
}
