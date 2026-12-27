import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { hostDir } from './device.js';

/**
 * How the unattended host's command line talks to the running host (package 7B): files in the host's own folder, never a
 * socket. A request is written whole into `control/requests/<id>.json`; the host reads it within a fraction of a second,
 * answers into `control/replies/<id>.json` and removes the request. Who may ask is who may write that folder: the host's
 * own user (the folder is made 0700). Nothing listens for it, so the host opens no port beyond the peer listener its
 * engine opens while a project is shared.
 *
 * The host takes only the ops in `CONTROL_OPS` (host/headless.ts), each body checked against its schema.
 */

export const controlDir = (dataDir: string): string => path.join(hostDir(dataDir), 'control');
const requests = (dataDir: string) => path.join(controlDir(dataDir), 'requests');
const replies = (dataDir: string) => path.join(controlDir(dataDir), 'replies');
const ID_RE = /^rq_[0-9a-f]{24}$/;
/** Requests read per pass, and the largest request file read. */
export const CONTROL_PER_PASS = 8;
export const CONTROL_MAX_BYTES = 64 * 1024;

export interface ControlRequest { id: string; op: string; body: unknown; at: number }
export type ControlReply = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: { code: string; message: string } };

function writeWhole(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

// ---------------------------------------------------------------- the command line's side

/** Writes a request and waits for its reply (polling every 100 ms), at most `timeoutMs`; the reply file is removed. */
export async function ask(dataDir: string, op: string, body: unknown, timeoutMs: number): Promise<ControlReply> {
  const id = `rq_${randomBytes(12).toString('hex')}`;
  writeWhole(path.join(requests(dataDir), `${id}.json`), JSON.stringify({ id, op, body, at: Date.now() } satisfies ControlRequest));
  const file = path.join(replies(dataDir), `${id}.json`);
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const reply = JSON.parse(fs.readFileSync(file, 'utf8')) as ControlReply;
      try { fs.rmSync(file, { force: true }); } catch { /* the host's sweep removes it */ }
      return reply;
    } catch { /* not there yet */ }
    if (Date.now() > until) {
      try { fs.rmSync(path.join(requests(dataDir), `${id}.json`), { force: true }); } catch { /* already taken */ }
      return { id, ok: false, error: { code: 'no-answer', message: `The host did not answer within ${Math.round(timeoutMs / 1000)} s. Is it running (status)?` } };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// ---------------------------------------------------------------- the host's side

/** The requests waiting, oldest first, at most CONTROL_PER_PASS; each file is removed as it is taken. */
export function takeRequests(dataDir: string): ControlRequest[] {
  let names: string[];
  try { names = fs.readdirSync(requests(dataDir)).filter((n) => n.endsWith('.json') && ID_RE.test(n.slice(0, -5))).sort(); } catch { return []; }
  const out: ControlRequest[] = [];
  for (const name of names.slice(0, CONTROL_PER_PASS)) {
    const file = path.join(requests(dataDir), name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > CONTROL_MAX_BYTES) { fs.rmSync(file, { force: true }); continue; }
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as ControlRequest;
      fs.rmSync(file, { force: true });
      if (raw && raw.id === name.slice(0, -5) && typeof raw.op === 'string') out.push({ id: raw.id, op: raw.op.slice(0, 80), body: raw.body, at: Number(raw.at) || 0 });
    } catch { try { fs.rmSync(file, { force: true }); } catch { /* next pass */ } }
  }
  return out;
}

export function answer(dataDir: string, reply: ControlReply): void {
  if (!ID_RE.test(reply.id)) return;
  writeWhole(path.join(replies(dataDir), `${reply.id}.json`), JSON.stringify(reply));
}

/** Replies nobody collected within ten minutes are removed. */
export function sweepReplies(dataDir: string, now = Date.now()): void {
  let names: string[];
  try { names = fs.readdirSync(replies(dataDir)); } catch { return; }
  for (const name of names) {
    const file = path.join(replies(dataDir), name);
    try { if (now - fs.statSync(file).mtimeMs > 10 * 60_000) fs.rmSync(file, { force: true }); } catch { /* gone */ }
  }
}
