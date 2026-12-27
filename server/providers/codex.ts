import fs from 'node:fs';
import path from 'node:path';
import type { ProviderCapability, ProviderStatus } from '../../shared/types.js';
import { homeDir, isWithinRoot, resolveBinary, runCli, type ResolvedBinary } from './common.js';
import { nowIso } from '../lib/ids.js';
import type { SessionExcerpt } from './claude.js';

/**
 * Codex CLI adapter (codex-cli 0.159.x inspected 2026-10-01).
 * Session history: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl (first line: session_meta).
 * Non-interactive run: `codex exec --json -s read-only -C <cwd> -` (prompt on stdin).
 */

export interface CodexSessionSummary {
  providerSessionId: string;
  cwd?: string;
  title?: string;
  startedAt?: string;
  lastActivityAt: string;
  originator?: string;
  threadSource?: string;
  cliVersion?: string;
  file: string;
  bytes: number;
}

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(homeDir(), '.codex');
}

function sessionFiles(limit: number): Array<{ file: string; mtime: number; size: number }> {
  const root = path.join(codexHome(), 'sessions');
  if (!fs.existsSync(root)) return [];
  const out: Array<{ file: string; mtime: number; size: number }> = [];
  // Walk year/month/day, newest first, stop early when we have enough.
  const years = fs.readdirSync(root).filter((y) => /^\d{4}$/.test(y)).sort().reverse();
  for (const y of years) {
    const months = fs.readdirSync(path.join(root, y)).filter((m) => /^\d{2}$/.test(m)).sort().reverse();
    for (const m of months) {
      const days = fs.readdirSync(path.join(root, y, m)).filter((d) => /^\d{2}$/.test(d)).sort().reverse();
      for (const d of days) {
        const dir = path.join(root, y, m, d);
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.jsonl')) continue;
          try {
            const st = fs.statSync(path.join(dir, f));
            out.push({ file: path.join(dir, f), mtime: st.mtimeMs, size: st.size });
          } catch {
            // skip
          }
        }
        if (out.length >= limit * 3) break;
      }
      if (out.length >= limit * 3) break;
    }
    if (out.length >= limit * 3) break;
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

function userText(payload: any): string | undefined {
  if (!payload || payload.role !== 'user') return undefined;
  const content = payload.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const c of content) if (c?.type === 'input_text' && typeof c.text === 'string') return c.text as string;
  }
  return undefined;
}

interface RolloutMeta {
  id?: string;
  cwd?: string;
  timestamp?: string;
  originator?: string;
  threadSource?: string;
  cliVersion?: string;
}
const metaCache = new Map<string, { mtimeMs: number; meta: RolloutMeta }>();

function field(head: string, name: string): string | undefined {
  const m = new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)"`).exec(head);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

/** Read only the first 16 KB of a rollout: the session_meta fields precede the long instructions text. */
function readRolloutMeta(file: string, mtimeMs: number): RolloutMeta {
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.meta;
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    head = buf.subarray(0, n).toString('utf8');
  } catch {
    head = '';
  }
  const meta: RolloutMeta = head.includes('"session_meta"')
    ? { id: field(head, 'id'), cwd: field(head, 'cwd'), timestamp: field(head, 'timestamp'), originator: field(head, 'originator'), threadSource: field(head, 'thread_source'), cliVersion: field(head, 'cli_version') }
    : {};
  metaCache.set(file, { mtimeMs, meta });
  return meta;
}

/** Sessions newest first. With `root`, every rollout is checked (cheaply) and only sessions run in that folder are returned. */
export function listCodexSessions(limit = 40, root?: string): CodexSessionSummary[] {
  if (root) {
    const out: CodexSessionSummary[] = [];
    for (const f of sessionFiles(100000)) {
      const meta = readRolloutMeta(f.file, f.mtime);
      if (!meta.cwd || !isWithinRoot(meta.cwd, root) || meta.threadSource === 'subagent') continue;
      out.push({
        providerSessionId: meta.id ?? path.basename(f.file, '.jsonl'),
        cwd: meta.cwd,
        title: firstUserText(f.file, f.size),
        startedAt: meta.timestamp,
        lastActivityAt: new Date(f.mtime).toISOString(),
        originator: meta.originator,
        threadSource: meta.threadSource,
        cliVersion: meta.cliVersion,
        file: f.file,
        bytes: f.size,
      });
      if (out.length >= limit) break;
    }
    return out;
  }
  const out: CodexSessionSummary[] = [];
  for (const f of sessionFiles(limit * 2)) {
    try {
      const fd = fs.openSync(f.file, 'r');
      const buf = Buffer.alloc(Math.min(f.size, 512 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n');
      let meta: any;
      let title: string | undefined;
      for (const line of lines) {
        if (!line) continue;
        let rec: any;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.type === 'session_meta' && !meta) meta = rec.payload ?? {};
        if (rec.type === 'response_item' && rec.payload?.type === 'message') {
          const t = userText(rec.payload);
          if (t && !t.startsWith('# AGENTS.md') && !t.startsWith('<')) {
            title = t.replace(/\s+/g, ' ').slice(0, 100);
            break;
          }
        }
      }
      if (!meta) continue;
      if (meta.thread_source === 'subagent') continue; // keep the list about user-visible threads
      out.push({
        providerSessionId: String(meta.id ?? meta.session_id ?? path.basename(f.file, '.jsonl')),
        cwd: meta.cwd,
        title,
        startedAt: meta.timestamp,
        lastActivityAt: new Date(f.mtime).toISOString(),
        originator: meta.originator,
        threadSource: meta.thread_source,
        cliVersion: meta.cli_version,
        file: f.file,
        bytes: f.size,
      });
      if (out.length >= limit) break;
    } catch {
      // skip unreadable
    }
  }
  return out;
}

function firstUserText(file: string, size: number): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(size, 512 * 1024));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('"response_item"')) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.type === 'response_item' && rec.payload?.type === 'message') {
          const t = userText(rec.payload);
          if (t && !t.startsWith('# AGENTS.md') && !t.startsWith('<')) return t.replace(/\s+/g, ' ').slice(0, 100);
        }
      } catch {
        // partial line
      }
    }
  } catch {
    // unreadable
  }
  return undefined;
}

export function readCodexSessionExcerpt(sessionId: string, maxTurns = 40): SessionExcerpt | undefined {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) return undefined;
  const match = sessionFiles(400).find((f) => path.basename(f.file).includes(sessionId));
  if (!match) return undefined;
  const cap = 6 * 1024 * 1024;
  const text = match.size > cap ? fs.readFileSync(match.file).subarray(0, cap).toString('utf8') : fs.readFileSync(match.file, 'utf8');
  const turns: SessionExcerpt['turns'] = [];
  let records = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    records++;
    if (turns.length >= maxTurns) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.type !== 'response_item' || rec.payload?.type !== 'message') continue;
      const p = rec.payload;
      if (p.role === 'user') {
        const t = userText(p);
        if (t && !t.startsWith('# AGENTS.md') && !t.startsWith('<')) turns.push({ role: 'user', at: rec.timestamp, text: t.slice(0, 400) });
      } else if (p.role === 'assistant') {
        const c = Array.isArray(p.content) ? p.content.find((x: any) => typeof x?.text === 'string')?.text : undefined;
        if (typeof c === 'string') turns.push({ role: 'assistant', at: rec.timestamp, text: c.slice(0, 400) });
      }
    } catch {
      // skip
    }
  }
  return { providerSessionId: sessionId, records, turns, truncated: match.size > cap || turns.length >= maxTurns };
}

export async function discoverCodex(binary: string, verified: Partial<Record<ProviderCapability['key'], { verifiedAt: string; evidence: string }>>, resolved?: ResolvedBinary | null): Promise<ProviderStatus> {
  const checkedAt = nowIso();
  const notes: string[] = [];
  // null is an authoritative miss from the asynchronous lookup.
  const bin = resolved === undefined ? resolveBinary(binary) : resolved;
  const caps: ProviderCapability[] = [];
  let version: string | undefined;
  let available = false;
  if (!bin) {
    caps.push({ key: 'availability', label: 'Installed', status: 'unavailable', detail: `"${binary}" isn’t installed on this PC. Install it, then click Check again in Set up.`, checkedAt });
  } else {
    const r = await runCli(bin, ['--version'], { timeoutMs: 20000 });
    if (r.ok) {
      version = r.stdout.trim().split('\n')[0];
      available = true;
      caps.push({ key: 'availability', label: 'Installed', status: 'verified', detail: `Found version ${version}`, evidence: r.command, checkedAt });
    } else {
      caps.push({ key: 'availability', label: 'Installed', status: 'unavailable', detail: `${r.command} failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || 'no output'}`, evidence: r.command, checkedAt });
    }
  }
  caps.push({
    key: 'discovery',
    label: 'See its open conversations',
    status: 'unsupported',
    detail: 'Lattice Aspect doesn’t list conversations that are open in the Codex app.',
    checkedAt,
  });
  const sessDir = path.join(codexHome(), 'sessions');
  if (fs.existsSync(sessDir)) {
    const n = listCodexSessions(5).length;
    caps.push({ key: 'session-history', label: 'Read past conversations', status: 'verified', detail: `Lattice Aspect can read them in ${sessDir} (${n > 0 ? 'recent conversations found' : 'none yet'}).`, evidence: sessDir, checkedAt });
  } else {
    caps.push({ key: 'session-history', label: 'Read past conversations', status: 'unavailable', detail: `${sessDir} not found.`, checkedAt });
  }
  const unverified = (what: string) => (available ? `${what} Not tried on this PC yet, because trying it would use your plan.` : 'Codex isn’t installed.');
  const sv = verified['start-session'];
  caps.push({
    key: 'start-session',
    label: 'Start an agent (no window, read-only)',
    status: !available ? 'unavailable' : sv ? 'verified' : 'implemented-unverified',
    detail: sv ? `Verified ${sv.verifiedAt}: ${sv.evidence}` : unverified('`codex exec --json -s read-only -C <cwd> -` with the packet on stdin.'),
    evidence: 'codex exec --json -s read-only',
    checkedAt,
  });
  caps.push({
    key: 'send-message',
    label: 'Queue a message for a conversation',
    status: available ? 'implemented-unverified' : 'unavailable',
    detail: unverified('`codex queue --thread <id> --message <text>` queues a message for a conversation you choose. It’s never used on its own.'),
    evidence: 'codex queue --thread <id> --message',
    checkedAt,
  });
  caps.push({
    key: 'resume',
    label: 'Continue',
    status: available ? 'implemented-unverified' : 'unavailable',
    detail: available ? '`codex exec resume <id>` (no window) or `codex resume <id>` in a terminal. The app shows the exact command.' : 'Codex isn’t installed.',
    evidence: 'codex exec resume <id>',
    checkedAt,
  });
  caps.push({ key: 'stop', label: 'Stop', status: available ? 'implemented-unverified' : 'unavailable', detail: 'Lattice Aspect can stop only the conversations it started.', checkedAt });
  notes.push('Lattice Aspect can’t control conversations in the Codex app. It only reads their saved history.');
  return { provider: 'codex', displayName: 'Codex CLI', available, version, binaryPath: bin?.path, checkedAt, capabilities: caps, notes };
}
