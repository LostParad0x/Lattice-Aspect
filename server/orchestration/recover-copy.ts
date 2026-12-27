import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { lockDataFolder } from '../lib/data-lock.js';
import { ORCH_SCHEMA, OrchestrationStore, writeDurable } from './store.js';
import { decodeEventFrame, encodedEventBytes, frameEvents, EVENT_RETAIN_BYTES, EVENT_RETAIN_COUNT } from './event-frames.js';
import type { ManagedEvent, ManagedState } from '../../shared/unified.js';

const MAX_COPY = 2_048_000_000, MAX_FILES = 65_000, MAX_JOURNAL = 512_000_000, MAX_OLD_FRAME = 16_000_000;
const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));
type Inventory = Array<{ path: string; bytes: number; sha256: string }>;
function localOrdinaryRoot(value: string) {
  if (!path.isAbsolute(value) || /^(?:\\\\|\/\/)|\p{Cc}/u.test(value) || process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':'))) throw new Error('Recovery requires an explicit ordinary local absolute path.');
  let at = path.parse(value).root;
  const parts = path.relative(at, path.resolve(value)).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(at, parts[i]!);
    if (!fs.existsSync(next)) return path.join(at, ...parts.slice(i));
    const stat = fs.lstatSync(next);
    if (stat.isSymbolicLink()) throw new Error('Recovery does not follow path aliases or reparse points. Select a direct local copy path.');
    at = fs.realpathSync.native(next); // Expand trusted on-disk 8.3 spelling before nesting checks or locks/writes.
  }
  return at;
}
async function inventory(root: string): Promise<Inventory> {
  const result: Inventory = []; let bytes = 0;
  async function walk(dir: string) {
    for await (const entry of await fs.promises.opendir(dir)) {
      const file = path.join(dir, entry.name), stat = await fs.promises.lstat(file);
      if (stat.isSymbolicLink() || stat.nlink > 1 && stat.isFile()) throw new Error('Copy contains a link or aliased file; recovery refuses to follow it.');
      if (stat.isDirectory()) { await walk(file); continue; }
      if (!stat.isFile() || (bytes += stat.size) > MAX_COPY || result.length >= MAX_FILES) throw new Error('Copy exceeds the finite 2.048 GB / 65,000-file recovery bound.');
      const hash = createHash('sha256'); for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      result.push({ path: path.relative(root, file), bytes: stat.size, sha256: hash.digest('hex') });
      await yieldTurn();
    }
  }
  await walk(root); return result.sort((a, b) => a.path.localeCompare(b.path));
}
async function copy(root: string, dest: string, files: Inventory) {
  for (const item of files) {
    const from = path.join(root, item.path), to = path.join(dest, item.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const input = fs.openSync(from, 'r'), output = fs.openSync(to, 'wx');
    try {
      const stat = fs.fstatSync(input); if (!stat.isFile() || stat.nlink > 1 || stat.size !== item.bytes) throw new Error('Source copy changed while being read.');
      const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024); let offset = 0;
      for (let n; (n = fs.readSync(input, buffer, 0, buffer.length, offset)) > 0;) { hash.update(buffer.subarray(0, n)); fs.writeFileSync(output, buffer.subarray(0, n)); offset += n; if (offset > item.bytes) throw new Error('Source copy grew during recovery'); await yieldTurn(); }
      if (offset !== item.bytes || hash.digest('hex') !== item.sha256) throw new Error('Source copy changed during recovery.');
      fs.fsyncSync(output);
    } finally { fs.closeSync(input); fs.closeSync(output); }
  }
}
async function* lines(file: string, maxLine: number, maxTotal: number): AsyncGenerator<Buffer> {
  if (fs.statSync(file).size > maxTotal) throw new Error('Input exceeds its finite recovery byte bound.');
  let pending = Buffer.alloc(0), total = 0;
  for await (const value of fs.createReadStream(file, { highWaterMark: 64 * 1024 })) {
    const chunk = value as Buffer; total += chunk.length; if (total > maxTotal) throw new Error('Input grew beyond its recovery bound.');
    pending = Buffer.concat([pending, chunk]);
    for (let end; (end = pending.indexOf(10)) >= 0;) { if (end + 1 > maxLine) throw new Error('Input frame exceeds the finite historical recovery limit.'); yield pending.subarray(0, end); pending = pending.subarray(end + 1); }
    if (pending.length >= maxLine) throw new Error('Input frame exceeds the finite historical recovery limit.');
  }
  if (pending.length) throw new Error('Incomplete input tail: originals are preserved. Recovery refuses to silently discard it; obtain a consistent copy or inspect the tail explicitly.');
}
async function reframe(input: string, output: string) {
  let nextSeq = 1, bytes = 0, frames = 0, oversized = 0;
  const events: ManagedEvent[] = []; const cursors: NonNullable<ManagedState['cursors']> = {};
  for await (const line of lines(input, MAX_OLD_FRAME, MAX_JOURNAL)) {
    const batch = decodeEventFrame(line, MAX_OLD_FRAME);
    if (line.length + 1 > 3_000_000) oversized++;
    if (batch.baseSeq !== undefined) {
      if (frames || !Number.isSafeInteger(batch.baseSeq) || batch.baseSeq < 1 || batch.baseSeq !== (batch.events[0]?.seq ?? batch.nextSeq)) throw new Error('Invalid historical prefix cursor');
      nextSeq = batch.baseSeq;
    }
    for (const event of batch.events) {
      if (event.seq !== nextSeq || typeof event.sessionId !== 'string' || typeof event.text !== 'string') throw new Error('Historical event identity or sequence is corrupt.');
      // Even an old event outside the retained window must be representable; do not silently bless it.
      for (const _frame of frameEvents([event], event.seq + 1)) { /* shared serialized bound */ }
      nextSeq++; events.push(event); bytes += encodedEventBytes(event) + 1;
      const cursor = cursors[event.sessionId] ??= { last: 0, trimmedThrough: 0 }; cursor.last = event.seq;
      while (events.length > EVENT_RETAIN_COUNT || bytes > EVENT_RETAIN_BYTES) { const old = events.shift()!; bytes -= encodedEventBytes(old) + 1; cursors[old.sessionId]!.trimmedThrough = old.seq; }
    }
    if (batch.nextSeq !== nextSeq) throw new Error('Historical journal cursor is not contiguous.');
    for (const [id, cursor] of Object.entries(batch.cursors ?? {})) {
      if (!Number.isSafeInteger(cursor.last) || !Number.isSafeInteger(cursor.trimmedThrough) || cursor.last >= nextSeq || cursor.trimmedThrough < 0 || cursor.trimmedThrough > cursor.last || cursors[id] && cursor.last < cursors[id]!.last) throw new Error('Historical session cursor is corrupt.');
      cursors[id] = { last: cursor.last, trimmedThrough: Math.max(cursors[id]?.trimmedThrough ?? 0, cursor.trimmedThrough) };
    }
    frames++; await yieldTurn();
  }
  const tmp = `${output}.recovery-writing`, fd = fs.openSync(tmp, 'wx');
  try { for (const frame of frameEvents(events, nextSeq, cursors, events[0]?.seq ?? nextSeq)) { fs.writeFileSync(fd, frame); await yieldTurn(); } fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, output);
  return { originalFrames: frames, oversizedFrames: oversized, nextSeq, retainedEvents: events.length, retainedSerializedBytes: bytes };
}
async function validateReferences(root: string, files: Inventory) {
  const checked = new Set<string>();
  const check = (value: any) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (['payloadRef', 'contextRef', 'dispatchRef'].includes(key)) {
        if (typeof item !== 'string' || !/^[a-f0-9]{64}$/.test(item)) throw new Error('Invalid payload reference');
        if (!checked.has(item)) {
          const file = path.join(root, 'orchestration/managed-history/payloads', `${item}.json`);
          if (!fs.existsSync(file) || fs.statSync(file).size > 8_000_000) throw new Error(`Missing or oversized payload ${item}`);
          const text = fs.readFileSync(file, 'utf8'); if (createHash('sha256').update(text).digest('hex') !== item) throw new Error(`Payload checksum mismatch ${item}`);
          checked.add(item); check(JSON.parse(text));
        }
      } else check(item);
    }
  };
  for (const item of files) {
    const normalized = item.path.replaceAll('\\', '/');
    if (!normalized.startsWith('orchestration/') || normalized.includes('/payloads/') || normalized.includes('events.jsonl')) continue;
    if (/\.jsonl$/.test(normalized)) { for await (const line of lines(path.join(root, item.path), 32_000_000, MAX_JOURNAL)) if (line.length) check(JSON.parse(line.toString('utf8'))); }
    else if (/\.json(?:$|\.bak$|\.v\d+\.bak$)/.test(normalized)) { if (item.bytes > 32_000_000) throw new Error('Snapshot exceeds finite recovery parser bound'); check(JSON.parse(fs.readFileSync(path.join(root, item.path), 'utf8'))); }
  }
  return checked.size;
}

export async function recoverCopy(options: { sourceCopy: string; output: string; confirmOfflineCopy: boolean; checkpoint?: (phase: string) => void }) {
  if (!options.confirmOfflineCopy || process.platform !== 'win32') throw new Error('This recovery command requires --confirm-offline-copy and the Windows data-folder ownership lock.');
  const source = localOrdinaryRoot(options.sourceCopy), output = localOrdinaryRoot(options.output);
  if (!fs.statSync(source).isDirectory() || fs.existsSync(output) || output.toLowerCase().startsWith(source.toLowerCase() + path.sep) || source.toLowerCase().startsWith(output.toLowerCase() + path.sep)) throw new Error('Select an existing consistent data copy and a new, separate output directory.');
  if (fs.existsSync(path.join(source, '.recovery-incomplete.json'))) throw new Error('The selected source is an unfinished recovery, not a consistent copy.');
  let ownershipError: Error | undefined;
  const release = await lockDataFolder(source, error => { ownershipError = error; });
  let lost: unknown;
  try {
    const original = await inventory(source); options.checkpoint?.('inventoried');
    const snapshot = path.join(source, 'orchestration/state.json');
    if (!fs.existsSync(snapshot) || fs.statSync(snapshot).size > 32_000_000) throw new Error('A bounded authoritative snapshot is required; recovery will not invent empty state.');
    const state = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
    if (!Number.isInteger(state.schemaVersion) || state.schemaVersion < 3 || state.schemaVersion > ORCH_SCHEMA || state.managed?.version !== 1 || !['sessions', 'actions', 'requests', 'events'].every(k => Array.isArray(state.managed[k]))) throw new Error('Unsupported or malformed operational schema.');
    for (const [name, key] of [['sessions', 'id'], ['actions', 'key'], ['requests', 'id']]) { const values = state.managed[name!].map((v: any) => v?.[key!]); if (values.some((v: any) => typeof v !== 'string' || !v) || new Set(values).size !== values.length) throw new Error(`Invalid or duplicate ${name} identity`); }
    const refs = await validateReferences(source, original);
    fs.mkdirSync(output); const rollback = path.join(output, 'rollback'), candidate = path.join(output, 'candidate'); fs.mkdirSync(rollback); fs.mkdirSync(candidate);
    writeDurable(path.join(candidate, '.recovery-incomplete.json'), JSON.stringify({ version: 1, state: 'incomplete', source }));
    await copy(source, rollback, original); options.checkpoint?.('rollback-complete');
    await copy(rollback, candidate, original); options.checkpoint?.('candidate-copied');
    const journal = path.join(candidate, 'orchestration/managed-history/events.jsonl');
    if (!fs.existsSync(journal)) throw new Error('No historical journal exists to reframe. Use full-data restoration instead.');
    const result = await reframe(path.join(rollback, 'orchestration/managed-history/events.jsonl'), journal); options.checkpoint?.('reframed');
    if (state.managed.nextSeq > result.nextSeq && state.schemaVersion >= 4) throw new Error('Snapshot is ahead of its journal; the input copy is not consistent.');
    // The service loader sees only a newly created candidate. No provider service is constructed or invoked.
    const recovered = new OrchestrationStore(candidate, writeDurable, { recoveryValidation: true });
    if (recovered.readOnly) throw new Error(recovered.readOnlyReason); recovered.save();
    const { RuntimeCustody } = await import('../agents/managed/custody.js');
    const custody = new RuntimeCustody(recovered.dir, recovered.state.managed);
    custody.assertAvailable(); // Validate exact action/generation and all process/attestation schema; never inspect or end a process.
    for (const item of original.filter(f => /orchestration[\\/]managed-history[\\/]action-ids[\\/]/.test(f.path))) {
      const index = JSON.parse(fs.readFileSync(path.join(candidate, item.path), 'utf8')), action = recovered.managedHistory.action(index.key);
      if (!action || createHash('sha256').update(action.id).digest('hex') + '.json' !== path.basename(item.path)) throw new Error('Archived action identity/index mismatch');
    }
    if (JSON.stringify(await inventory(source)) !== JSON.stringify(original)) throw new Error('Input changed; candidate was not marked ready.');
    if (ownershipError) throw ownershipError;
    options.checkpoint?.('validated');
    const manifest = { version: 1, tool: 'agentic-os-copy-recovery-v1', state: 'ready', createdAt: new Date().toISOString(), source, rollback, candidate, schemaVersion: ORCH_SCHEMA, limits: { copyBytes: MAX_COPY, files: MAX_FILES, journalBytes: MAX_JOURNAL, historicalFrameBytes: MAX_OLD_FRAME }, result, validatedPayloads: refs, original, candidateFiles: (await inventory(candidate)).filter(f => f.path !== '.recovery-incomplete.json'), effects: 'No provider effects, replay, custody clearance or delivery verdict performed.' };
    writeDurable(path.join(output, 'RECOVERY-MANIFEST.json'), JSON.stringify(manifest, null, 2));
    fs.unlinkSync(path.join(candidate, '.recovery-incomplete.json'));
    return manifest;
  } catch (error) {
    lost = error;
    if (fs.existsSync(output)) writeDurable(path.join(output, 'RECOVERY-FAILED.json'), JSON.stringify({ state: 'incomplete', error: (error as Error).message }));
    throw error;
  } finally { await release().catch(error => { if (!lost) throw error; }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), value = (name: string) => args[args.indexOf(name) + 1];
  if (!args.includes('--source-copy') || !args.includes('--output') || !args.includes('--confirm-offline-copy')) throw new Error('Usage: node --import tsx server/orchestration/recover-copy.ts --source-copy C:\\offline-copy --output C:\\new-recovery --confirm-offline-copy');
  const result = await recoverCopy({ sourceCopy: value('--source-copy')!, output: value('--output')!, confirmOfflineCopy: true });
  process.stdout.write(`Recovered candidate: ${result.candidate}\nManifest: ${path.join(path.dirname(result.candidate), 'RECOVERY-MANIFEST.json')}\nOriginal and full rollback copy preserved. No provider effects performed.\n`);
}
