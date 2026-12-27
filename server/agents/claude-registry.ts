import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../lib/paths.js';
import { SESSION_ID_RE } from './transcripts.js';

/**
 * Claude Code's registry of live sessions, read strictly read-only. Claude Code keeps one <CLAUDE_HOME>/sessions/<pid>.json
 * per running session, the Claude app's conversations included (inspected 2026-10-02, Claude Code 2.1.286). Each names
 * the session's private messaging pipe, which Claude sessions use to message each other.
 *  - Only five fields are read: pid, sessionId, status, name and messagingSocketPath.
 *  - The registry also holds <pid>.<hash>.key files, which authenticate sessions to each other. They are never opened.
 *  - A file can outlive its process, so callers count an entry only when `claude agents` also reports the session live.
 */

export interface ClaudePeer {
  sessionId: string;
  pid?: number;
  /** The session's messaging pipe, as Claude Code's own SendMessage addresses it: uds:<path>. */
  address: string;
  status?: string;
  name?: string;
}

const FILE_RE = /^\d{1,10}\.json$/;
const MAX_BYTES = 64 * 1024;
/** A Windows named pipe or an absolute Unix socket path, with no characters that could carry anything else. */
const PIPE_RE = /^(\\\\\.\\pipe\\[A-Za-z0-9._\\-]{1,200}|\/[A-Za-z0-9._/-]{1,300})$/;
const cache = new Map<string, { mtimeMs: number; size: number; peer?: ClaudePeer }>();

/** Session id → its live-session entry. A missing or unreadable registry is an empty map. */
export function readClaudeRegistry(dir: string | undefined): Map<string, ClaudePeer> {
  const out = new Map<string, { peer: ClaudePeer; mtimeMs: number }>();
  if (!dir) return new Map();
  let base: string;
  let names: fs.Dirent[];
  try {
    base = fs.realpathSync.native(dir);
    names = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return new Map();
  }
  for (const ent of names) {
    if (!ent.isFile() || !FILE_RE.test(ent.name)) continue;
    const file = path.join(base, ent.name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_BYTES || !isInside(base, fs.realpathSync.native(file))) continue;
    } catch {
      continue;
    }
    let hit = cache.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
      let peer: ClaudePeer | undefined;
      try {
        peer = pick(JSON.parse(fs.readFileSync(file, 'utf8')));
      } catch {
        peer = undefined; // mid-write or malformed: skipped until it reads cleanly
      }
      hit = { mtimeMs: st.mtimeMs, size: st.size, peer };
      cache.set(file, hit);
    }
    // when a stale file and a live one name the same session, the newer one wins
    if (hit.peer && (out.get(hit.peer.sessionId)?.mtimeMs ?? -1) < st.mtimeMs) out.set(hit.peer.sessionId, { peer: hit.peer, mtimeMs: st.mtimeMs });
  }
  return new Map([...out].map(([id, v]) => [id, v.peer]));
}

function pick(raw: unknown): ClaudePeer | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== 'string' || !SESSION_ID_RE.test(r.sessionId)) return undefined;
  if (typeof r.messagingSocketPath !== 'string' || !PIPE_RE.test(r.messagingSocketPath)) return undefined;
  return {
    sessionId: r.sessionId.toLowerCase(),
    ...(typeof r.pid === 'number' && Number.isInteger(r.pid) ? { pid: r.pid } : {}),
    address: `uds:${r.messagingSocketPath}`,
    ...(typeof r.status === 'string' && /^[a-z-]{1,20}$/.test(r.status) ? { status: r.status } : {}),
    ...(typeof r.name === 'string' && r.name.trim() ? { name: r.name.trim().slice(0, 120) } : {}),
  };
}
