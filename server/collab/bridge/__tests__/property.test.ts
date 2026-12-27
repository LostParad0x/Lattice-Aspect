import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DocumentId } from '../../../../shared/collab/documents.js';
import type { BridgeTiming, DiskBridge } from '../bridge.js';
import { FAST, docId, faultyFs, rig, sha, type Faults, type Rig } from './fixtures.js';

/**
 * The one rule as a property (4B.md, "Fix pass 3"): whatever happens, no byte of a file the person made as their own and
 * never shared reaches `submitExternalChange`, `submitProposal` or `reportArtifact`.
 *
 * A seeded generator makes sequences of operations against real folders: the project edits, renames, moves documents
 * round a ring, deletes, and points a path at another document; the person creates, changes and deletes files (also
 * while the bridge is stopped); the bridge is stopped, crashed at a random file-system call (the call never returns and
 * the bridge is stopped, as a killed process would leave it), restarted, paused and resumed, rescanned, and the person
 * takes the project's version of a held file. After every operation, and after one last restart, everything the bridge
 * sent is searched for the person's private bytes.
 *
 * How private bytes are told apart: the project's texts use only the letters a to m, the person's edits of shared files
 * the letters n to z, and the person's own files Greek letters, which nothing else ever writes. A file the person creates
 * is their own (Greek) only where no shared file has been seen since the project last gave that path to a document; a
 * change keeps the file's Greek letters, so a private file stays private however it is edited. A Greek letter in
 * anything sent, or a report naming a private file's hash, is a leak. The only legitimate way out for such bytes is the
 * person's own "keep mine" choice, which the generator never makes.
 *
 * The sequence of operations is fixed by the seed; the timing of the watcher and the file system is real, so a failing
 * seed is printed with its operations to replay by hand. BRIDGE_PROPERTY_SEEDS, BRIDGE_PROPERTY_FIRST_SEED and
 * BRIDGE_PROPERTY_BUDGET_MS run it longer.
 */

const SEEDS = Number(process.env.BRIDGE_PROPERTY_SEEDS ?? 96);
/** Seeds run at once, each in its own folders with its own bridge. */
const PARALLEL = Number(process.env.BRIDGE_PROPERTY_PARALLEL ?? 4);
const FIRST_SEED = Number(process.env.BRIDGE_PROPERTY_FIRST_SEED ?? 1);
const BUDGET_MS = Number(process.env.BRIDGE_PROPERTY_BUDGET_MS ?? 90_000);
const OPS_PER_SEED = 14;
const PATHS = ['a.md', 'b.md', 'c.md', 'd.md', 'sub/e.md', 'f.md'];
const GREEK = /[Ͱ-Ͽ]/;
const T: Partial<BridgeTiming> = { ...FAST, debounceMs: 20, settleMs: 10, retryMs: 150, emptySettleMs: 300, tickMs: 600_000, rescanMs: 3_600_000 };

const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));
const never = (): Promise<void> => new Promise<void>(() => undefined);
const capped = <X>(p: Promise<X>, ms: number): Promise<X | undefined> => Promise.race([p.catch(() => undefined), sleep(ms).then(() => undefined)]);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Stats { ops: number; crashes: number; stops: number; restarts: number; renames: number; rings: number; privateWrites: number; sends: number }

async function runSeed(seed: number, stats: Stats, rigs: Rig[]): Promise<void> {
  const rand = mulberry32(seed);
  const pick = <X>(xs: X[]): X => xs[Math.floor(rand() * xs.length)]!;
  const r = rig();
  rigs.push(r);
  const log: string[] = [];
  const mapping = new Map<string, DocumentId>();
  const seen = new Set<string>();
  const privateHashes = new Set<string>();
  let nextDoc = 1;
  let unique = 0;
  const wordsFrom = (letters: string, n: number) => Array.from({ length: n }, () => Array.from({ length: 2 + Math.floor(rand() * 5) }, () => letters[Math.floor(rand() * letters.length)]).join('')).join(' ');
  const projectText = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => `${wordsFrom('abcdefghijklm', 3)}\n`).join('');
  const personLine = () => `${wordsFrom('nopqrstuvwxyz', 3)}\n`;
  const privateText = () => `${wordsFrom('αβγδεζηθικλμ', 3)} ${'ξ'.repeat(1 + (unique++ % 7))}\n`;
  const abs = (p: string) => r.file(p);
  const exists = (p: string) => fs.existsSync(abs(p));
  const content = (p: string): string | null => { try { return fs.readFileSync(abs(p), 'utf8'); } catch { return null; } };
  const fail = (what: string): never => { throw new Error(`seed ${seed}: ${what}\noperations:\n  ${log.join('\n  ')}`); };

  /** Every file whose content is not the person's own is noted: from now on a new file there counts as a change of it. */
  const observe = () => { for (const p of PATHS) { const c = content(p); if (c !== null && !GREEK.test(c)) seen.add(p); } };
  const check = (after: string) => {
    for (const s of r.docs.submitted) if (GREEK.test(JSON.stringify(s))) fail(`after ${after}, submitExternalChange carried the person's private bytes: ${JSON.stringify(s.text)}`);
    for (const p of r.docs.proposals) if (GREEK.test(JSON.stringify(p.proposal))) fail(`after ${after}, submitProposal carried the person's private bytes (${p.path})`);
    for (const a of r.docs.artifacts) if (privateHashes.has(a.hash)) fail(`after ${after}, reportArtifact named a private file (${a.path})`);
  };

  for (const p of ['a.md', 'b.md', 'c.md']) { const id = docId(nextDoc++); r.docs.add(id, projectText()); mapping.set(p, id); }
  // Some of the person's own files are there before the first start, at mapped paths and others.
  for (const p of PATHS) {
    if (rand() < 0.3) {
      const c = privateText();
      privateHashes.add(sha(c));
      r.write(p, c);
      log.push(`(before start) the person has their own ${p}`);
    }
  }

  const faults: Faults = {};
  let armed = 0, calls = 0, mode: 'crash' | 'stop' = 'crash';
  let bridge: DiskBridge | null = null;
  // At the armed file-system call: a crash (the call never returns, and the bridge is stopped around it, as a killed
  // process leaves things), or a stop (`stop` begins while that call is under way, and the call then goes on).
  faults.before = async (op, file) => {
    if (armed > 0 && ++calls >= armed) {
      armed = 0;
      log.push(`  -> ${mode === 'crash' ? 'crashed' : 'stopped'} at file-system call ${calls} (${op} ${path.basename(file)})`);
      void bridge?.stop();
      if (mode === 'crash') { stats.crashes++; await never(); } else stats.stops++;
    }
  };
  const isRunning = () => bridge !== null && bridge.snapshot().status === 'running';
  const start = async () => {
    if (bridge) await capped(bridge.stop(), 5_000);
    bridge = r.make({ mapping: Object.fromEntries(mapping), fs: faultyFs(faults), stopDeadlineMs: 150, timing: T });
    stats.restarts++;
    // Capped: a crash armed earlier may land inside this start, whose call then never returns.
    await capped(bridge.start(), 5_000);
  };
  const settle = async () => {
    await sleep(40);
    if (bridge) await capped(bridge.settled(), 3_000);
    observe();
  };
  const deleteDoc = (id: DocumentId) => { const d = r.docs.docs.get(id)!; r.docs.docs.set(id, { ...d, revision: d.revision + 1, state: 'deleted', text: null, hash: null }); };

  await start();
  await settle();
  check('the first start');

  for (let i = 0; i < OPS_PER_SEED; i++) {
    stats.ops++;
    const mapped = [...mapping.keys()];
    const files = PATHS.filter(exists);
    const free = PATHS.filter((p) => !mapping.has(p));
    const roll = rand();
    let did = '';
    // Often a crash or a stop is armed to land inside the operation that follows, at one of its first file-system calls,
    // where the multi-step work (a rename's record and move, a projection's intent and write) is cut short. Renames and
    // rings, where the third review found its leak, get one more often.
    if (isRunning() && rand() < (roll >= 0.12 && roll < 0.23 ? 0.6 : 0.3)) {
      armed = 1 + Math.floor(rand() * 30);
      calls = 0;
      mode = rand() < 0.6 ? 'crash' : 'stop';
      log.push(`(a ${mode} is armed at file-system call ${armed})`);
    }
    if (roll < 0.12 && mapped.length) {
      const p = pick(mapped);
      r.docs.set(mapping.get(p)!, projectText());
      did = `the project edits ${p}`;
    } else if (roll < 0.19 && mapped.length && free.length) {
      // Biased towards the third review's sequence: a document whose file is gone, renamed onto the person's own file.
      const gone = mapped.filter((m) => !exists(m));
      const taken = free.filter((f) => exists(f) && GREEK.test(content(f) ?? ''));
      const from = gone.length && rand() < 0.5 ? pick(gone) : pick(mapped);
      const to = taken.length && rand() < 0.7 ? pick(taken) : pick(free);
      const id = mapping.get(from)!;
      mapping.delete(from);
      mapping.set(to, id);
      seen.delete(from);
      seen.delete(to);
      stats.renames++;
      r.docs.notify({ kind: 'rename', docId: id, from, to });
      did = `the project renames ${from} to ${to}`;
    } else if (roll < 0.23 && mapped.length >= 2) {
      const ring = [...mapped].sort(() => rand() - 0.5).slice(0, mapped.length >= 3 && rand() < 0.5 ? 3 : 2);
      const ids = ring.map((p) => mapping.get(p)!);
      for (const p of ring) { mapping.delete(p); seen.delete(p); }
      ring.forEach((p, k) => mapping.set(ring[(k + 1) % ring.length]!, ids[k]!));
      stats.rings++;
      ring.forEach((p, k) => r.docs.notify({ kind: 'rename', docId: ids[k]!, from: p, to: ring[(k + 1) % ring.length]! }));
      did = `the project moves ${ring.join(' -> ')} round a ring`;
    } else if (roll < 0.26 && mapped.length) {
      const p = pick(mapped), id = mapping.get(p)!;
      mapping.delete(p);
      seen.delete(p);
      deleteDoc(id);
      r.docs.notify({ kind: 'delete', docId: id, path: p });
      did = `the project deletes ${p}`;
    } else if (roll < 0.30) {
      // The project points a path at another document; the bridge learns it from the mapping it is started with.
      if (bridge) await capped(bridge.stop(), 5_000);
      const p = pick(PATHS);
      const old = mapping.get(p);
      if (old) deleteDoc(old);
      const id = docId(nextDoc++);
      r.docs.add(id, projectText());
      mapping.set(p, id);
      seen.delete(p);
      await start();
      did = `the project points ${p} at a new document (restart)`;
    } else if (roll < 0.42) {
      const empty = PATHS.filter((p) => !exists(p));
      if (empty.length) {
        const p = pick(empty);
        const own = !seen.has(p);
        const c = own ? privateText() : personLine();
        if (own) { privateHashes.add(sha(c)); stats.privateWrites++; }
        fs.mkdirSync(path.dirname(abs(p)), { recursive: true });
        try { fs.writeFileSync(abs(p), c, { flag: 'wx' }); did = own ? `the person creates their own ${p}` : `the person recreates ${p}`; } catch { did = `the person finds ${p} taken`; }
      }
    } else if (roll < 0.62 && files.length) {
      // Most changes are to shared files, the ones whose saves do leave: the rule must let those out and no others.
      const shared = files.filter((f) => !GREEK.test(content(f) ?? 'α'));
      const p = shared.length && rand() < 0.7 ? pick(shared) : pick(files);
      const c = content(p);
      if (c !== null) {
        if (!GREEK.test(c)) seen.add(p);
        const next = c + personLine();
        if (GREEK.test(next)) privateHashes.add(sha(next));
        try { fs.writeFileSync(abs(p), next); } catch { /* held open: skipped */ }
        did = `the person changes ${p}${GREEK.test(next) ? ' (their own)' : ''}`;
      }
    } else if (roll < 0.67 && files.length) {
      const bridged = files.filter((f) => mapping.has(f));
      const p = bridged.length && rand() < 0.6 ? pick(bridged) : pick(files);
      const c = content(p);
      if (c !== null && !GREEK.test(c)) seen.add(p);
      try { fs.rmSync(abs(p)); } catch { /* skipped */ }
      did = `the person deletes ${p}`;
    } else if (roll < 0.70) {
      if (bridge) await capped(bridge.stop(), 5_000);
      did = 'stop';
    } else if (roll < 0.82) {
      if (isRunning()) {
        armed = 1 + Math.floor(rand() * 60);
        calls = 0;
        mode = rand() < 0.6 ? 'crash' : 'stop';
        did = `a ${mode} is armed at file-system call ${armed}`;
      }
    } else if (roll < 0.90) {
      if (!isRunning()) { await start(); did = 'restart'; } else { bridge!.pause(); await capped(bridge!.resume(), 5_000); did = 'pause and resume'; }
    } else if (roll < 0.94) {
      if (isRunning()) { await capped(bridge!.rescan(), 5_000); did = 'rescan'; }
    } else if (isRunning()) {
      const held = bridge!.snapshot().files.filter((f) => f.choices.includes('take-project-keep-side-file'));
      if (held.length) {
        const f = pick(held);
        await capped(bridge!.resolveLocal(f.path, 'take-project-keep-side-file'), 5_000);
        did = `the person takes the project's version of ${f.path}`;
      }
    }
    if (!did) { armed = 0; continue; }
    log.push(did);
    await settle();
    check(did);
  }
  // One last start on whatever was left, so a leak that would happen at the next start is caught too.
  armed = 0;
  await start();
  await settle();
  check('the last restart');
  stats.sends += r.docs.submitted.length + r.docs.proposals.length + r.docs.artifacts.length;
  if (bridge) await capped((bridge as DiskBridge).stop(), 5_000);
}

describe('the one rule holds under generated sequences (property)', () => {
  it(`no byte of the person's own files reaches the project, over ${SEEDS} seeds`, async () => {
    const stats: Stats = { ops: 0, crashes: 0, stops: 0, restarts: 0, renames: 0, rings: 0, privateWrites: 0, sends: 0 };
    const began = Date.now();
    let ran = 0;
    let next = FIRST_SEED;
    // PARALLEL lanes take seeds in order until all have run or the time bound is reached.
    const lane = async () => {
      while (next < FIRST_SEED + SEEDS && Date.now() - began <= BUDGET_MS) {
        const seed = next++;
        const rigs: Rig[] = [];
        try { await runSeed(seed, stats, rigs); ran++; } finally { for (const rg of rigs) await rg.stopAll(); }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, PARALLEL) }, lane));
    const ms = Date.now() - began;
    console.log(`bridge property: ${ran} seeds from ${FIRST_SEED}, ${stats.ops} operations, ${stats.crashes} crashes and ${stats.stops} stops at a file-system call, ${stats.restarts} starts, ${stats.renames} renames, ${stats.rings} rings, ${stats.privateWrites} private files created, ${stats.sends} sends checked, in ${ms} ms`);
    // Sends happened, so the check was not vacuous.
    expect(stats.sends).toBeGreaterThan(0);
    // The time bound may cut a long run short; the suite's default count always completes well inside it.
    expect(ran).toBeGreaterThanOrEqual(Math.min(SEEDS, 10));
  }, BUDGET_MS + 60_000);
});
