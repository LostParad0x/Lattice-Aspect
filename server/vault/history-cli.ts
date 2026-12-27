import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { userPaths } from '../lib/user-paths.js';
import { VaultService } from '../vault.js';
import { HISTORY_BOUNDS } from './history.js';
import { VAULT_WHO } from './types.js';
import type { RestoreItem, VaultWriteRefused } from './write.js';

/**
 * The owner's command line for the vault's history (upgrade plan 2.0, 2026-11-10), run by scripts/vault-history.mjs:
 *
 *   list    --vault <path> [--note <rel>] [--json]                     notes the app changed, or one note's versions
 *   show    --vault <path> --note <rel> --version <id> [--raw]         a kept version (--raw: its bytes only)
 *   restore --vault <path> --note <rel> --version <id> [--apply]       put one version back
 *   restore --vault <path> --since <time> [--apply]                    every note the app changed since then, as it was
 *   recover --vault <path> [--apply] [--repair]                        finish interrupted writes after a crash
 *
 * It refuses to run without --vault: the vault is always named, never assumed. restore and recover are dry runs unless
 * --apply is given. --history <dir> names the history store; otherwise it is the app's own (lib/user-paths.ts). A
 * restore from here keeps what it replaces like any other write, so it can be undone, and drops no version: the limits
 * are applied by the app on its next write.
 */

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
  raw?: (bytes: Buffer) => void;
}

const USAGE = [
  'usage: node scripts/vault-history.mjs <list|show|restore|recover> --vault <path> [options]',
  '  list    [--note <rel>] [--json]',
  '  show    --note <rel> --version <id> [--raw]',
  '  restore (--note <rel> --version <id> | --since <time>) [--apply]   (a dry run without --apply)',
  '  recover [--apply] [--repair]                                       (a dry run without --apply)',
  '  --history <dir>   the history store (default: the app\'s own, under its data folder)',
].join('\n');

function appRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
}

const short = (h: string | null | undefined) => (h ? h.slice(0, 12) : '(none)');
const whoText = (w: Record<string, unknown>) => Object.entries(w).map(([k, v]) => `${k}=${String(v)}`).join(',') || '-';

function itemLine(i: RestoreItem | VaultWriteRefused, applied: boolean): { line: string; ok: boolean } {
  if ('ok' in i) return { line: `refused  ${i.path}: ${i.message}`, ok: false };
  const what = i.action === 'unchanged' ? 'unchanged' : i.action === 'remove' ? 'remove   ' : 'restore  ';
  const base = `${what} ${i.path}  ${short(i.from)} -> ${short(i.to)}  (version ${i.versionId})`;
  if (!applied || i.action === 'unchanged') return { line: base, ok: true };
  const r = i.result;
  if (!r) return { line: `${base}  not done`, ok: false };
  if (r.ok) return { line: `${base}  done${r.versionId ? `; undo with --version ${r.versionId}` : ''}`, ok: true };
  return { line: `${base}  NOT done: ${r.message}`, ok: false };
}

export function runHistoryCli(argv: string[], io: CliIO, env: NodeJS.ProcessEnv = process.env): number {
  const [cmd, ...rest] = argv;
  const opt = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    const v = i >= 0 ? rest[i + 1] : undefined;
    return v && !v.startsWith('--') ? v : undefined;
  };
  const flag = (name: string) => rest.includes(`--${name}`);
  if (!cmd || !['list', 'show', 'restore', 'recover'].includes(cmd)) {
    io.err(USAGE);
    return 2;
  }
  const vaultArg = opt('vault');
  if (!vaultArg) {
    io.err('Refused: name the vault with --vault <path>. Nothing was read or changed.');
    return 2;
  }
  const vault = path.resolve(vaultArg);
  let isDir = false;
  try {
    isDir = fs.statSync(vault).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    io.err(`Refused: ${vault} is not a folder. Nothing was read or changed.`);
    return 2;
  }
  const historyDir = path.resolve(opt('history') ?? userPaths({ appRoot: appRoot(), env }).vaultHistory);
  const svc = new VaultService(vault, { historyDir, history: { maxVersions: HISTORY_BOUNDS.maxVersions.max, maxBytes: HISTORY_BOUNDS.maxBytes.max } });
  const who = VAULT_WHO.ownerCli();
  const apply = flag('apply');
  io.err(`vault ${vault}\nhistory ${historyDir}`);

  if (cmd === 'list') {
    const note = opt('note');
    if (!note) {
      const notes = svc.history?.notes() ?? [];
      if (flag('json')) io.out(JSON.stringify(notes.map((n) => ({ path: n.path, versions: n.versions.length, latest: n.versions[n.versions.length - 1]?.at })), null, 2));
      else if (!notes.length) io.out('The app has changed no note of this vault (nothing kept).');
      else for (const n of notes) io.out(`${n.path}  ${n.versions.length} version(s), latest ${n.versions[n.versions.length - 1]?.at}`);
      return 0;
    }
    const versions = svc.versions(who, note);
    if (flag('json')) io.out(JSON.stringify(versions, null, 2));
    else if (!versions.length) io.out(`No kept versions of ${note}.`);
    else for (const v of versions) io.out(`${v.id}  ${v.at}  ${v.op.padEnd(7)}  ${v.existed ? `${String(v.size).padStart(8)} B ${short(v.hash)}` : '  (did not exist)   '}  ${whoText(v.who)}  ${v.why}`);
    return 0;
  }

  if (cmd === 'show') {
    const note = opt('note'), id = opt('version');
    if (!note || !id) {
      io.err('Name the note and the version: --note <rel> --version <id>.');
      return 2;
    }
    const v = svc.versions(who, note).find((x) => x.id === id);
    if (!v) {
      io.err(`No kept version ${id} of ${note}.`);
      return 1;
    }
    let bytes: Buffer | undefined;
    try {
      bytes = svc.history?.content(v);
    } catch (err) {
      io.err((err as Error).message);
      return 1;
    }
    if (flag('raw')) {
      if (bytes) (io.raw ?? ((b: Buffer) => io.out(b.toString('utf8'))))(bytes);
      return 0;
    }
    io.out(`path ${v.path}\nversion ${v.id}\nat ${v.at}\nop ${v.op}\nwho ${whoText(v.who)}\nwhy ${v.why}\nexisted ${v.existed}\nhash ${v.hash ?? '(none)'}\nsize ${v.size}\nreplaced by ${v.replacedBy ?? '(removed)'}\n---`);
    io.out(bytes ? bytes.toString('utf8') : '(the note did not exist before this change)');
    return 0;
  }

  if (cmd === 'restore') {
    const note = opt('note'), id = opt('version'), since = opt('since');
    if (!(note && id) && !since) {
      io.err('Name what to restore: --note <rel> --version <id>, or --since <time>.');
      return 2;
    }
    const why = 'restored from the command line';
    const items: Array<RestoreItem | VaultWriteRefused> = [];
    if (since) {
      const r = svc.restoreSince(who, since, why, { dryRun: !apply });
      if ('ok' in r) {
        io.err(r.message);
        return 1;
      }
      items.push(...r.items);
    } else items.push(svc.restore(who, note!, id!, why, { dryRun: !apply }));
    let ok = true;
    for (const i of items) {
      const l = itemLine(i, apply);
      ok &&= l.ok;
      io.out(l.line);
    }
    if (!items.length) io.out('Nothing to restore: the app changed no note of this vault since then.');
    if (!apply) io.out('Dry run: nothing was changed. Add --apply to restore.');
    return ok ? 0 : 1;
  }

  // recover
  const r = svc.recover(who, { dryRun: !apply, repair: flag('repair') });
  if ('ok' in r) {
    io.err(r.message);
    return 1;
  }
  for (const t of r.removedTemps) io.out(`temporary file ${apply ? 'removed' : 'to remove'}: ${t}`);
  for (const p of r.completed) io.out(`finished (the new note is whole): ${p}`);
  for (const p of r.notApplied) io.out(`not applied (the old note is whole): ${p}`);
  for (const p of r.inFlight) io.out(`being written by another process now, left alone: ${p}`);
  for (const s of r.suspect) io.out(`SUSPECT ${s.path}: neither the content before (${short(s.before)}) nor after (${short(s.after)}) the interrupted write; now ${short(s.current)}${s.repaired ? (s.repaired.ok ? '; put back to the content before' : `; not put back: ${s.repaired.message}`) : '; --apply --repair puts it back to the content before'}`);
  if (r.orphans) io.out(`${r.orphans} stray cop${r.orphans === 1 ? 'y' : 'ies'} in the history store ${apply ? 'removed' : 'to remove'}`);
  if (!r.removedTemps.length && !r.completed.length && !r.notApplied.length && !r.suspect.length && !r.inFlight.length && !r.orphans) io.out('Nothing to recover.');
  if (!apply) io.out('Dry run: nothing was changed. Add --apply to recover.');
  return r.suspect.some((s) => !s.repaired?.ok) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runHistoryCli(process.argv.slice(2), {
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
    raw: (b) => process.stdout.write(b),
  });
}
