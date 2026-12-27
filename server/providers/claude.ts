import fs from 'node:fs';
import path from 'node:path';
import type { ProviderCapability, ProviderStatus } from '../../shared/types.js';
import { homeDir, isWithinRoot, resolveBinary, runCli, type ResolvedBinary } from './common.js';
import { nowIso } from '../lib/ids.js';

/**
 * Claude Code adapter. Everything here is based on the installed CLI (`claude --help`, 2.1.x) and the
 * on-disk session store (~/.claude/projects/<encoded-cwd>/<session>.jsonl), inspected on 2026-10-01.
 * Nothing is simulated: capabilities report how they were established.
 */

export interface ClaudeSessionSummary {
  providerSessionId: string;
  cwd?: string;
  title?: string;
  startedAt?: string;
  lastActivityAt: string;
  version?: string;
  file: string;
  bytes: number;
}

export interface SessionExcerpt {
  providerSessionId: string;
  records: number;
  turns: Array<{ role: 'user' | 'assistant'; at?: string; text: string }>;
  truncated: boolean;
}

export function claudeProjectsDir(): string {
  return path.join(homeDir(), '.claude', 'projects');
}

export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function firstText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && (block as any).type === 'text' && typeof (block as any).text === 'string') return (block as any).text as string;
    }
    const first = content[0] as any;
    if (first?.type === 'image') return '(image)';
  }
  return '';
}

/** Sessions newest first. With `root`, only sessions whose working directory is the root or inside it. */
export function listClaudeSessions(limit = 40, root?: string): ClaudeSessionSummary[] {
  const projectsDir = claudeProjectsDir();
  if (!fs.existsSync(projectsDir)) return [];
  const files: Array<{ file: string; mtime: number; size: number; dir: string }> = [];
  for (const dir of fs.readdirSync(projectsDir)) {
    const abs = path.join(projectsDir, dir);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (root) {
      // Folder names encode the cwd lossily (every non-alphanumeric becomes "-"), so match by prefix here and by the real cwd below.
      const enc = encodeCwd(path.resolve(root)).toLowerCase();
      const d = dir.toLowerCase();
      if (d !== enc && !d.startsWith(enc + '-')) continue;
    }
    for (const f of fs.readdirSync(abs)) {
      if (!f.endsWith('.jsonl')) continue;
      try {
        const fst = fs.statSync(path.join(abs, f));
        files.push({ file: path.join(abs, f), mtime: fst.mtimeMs, size: fst.size, dir: abs });
      } catch {
        // skip
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out: ClaudeSessionSummary[] = [];
  for (const f of files.slice(0, limit)) {
    const id = path.basename(f.file, '.jsonl');
    let cwd: string | undefined;
    let startedAt: string | undefined;
    let version: string | undefined;
    let title: string | undefined;
    try {
      const fd = fs.openSync(f.file, 'r');
      const buf = Buffer.alloc(Math.min(f.size, 256 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes('"type":"user"')) continue;
        try {
          const rec = JSON.parse(line);
          if (rec.type !== 'user') continue;
          cwd = rec.cwd;
          startedAt = rec.timestamp;
          version = rec.version;
          const text = firstText(rec.message?.content);
          if (text && !text.startsWith('<')) title = text.replace(/\s+/g, ' ').slice(0, 100);
          break;
        } catch {
          // partial line
        }
      }
    } catch {
      // unreadable
    }
    const titleFile = path.join(f.dir, id, 'custom-title.json');
    if (fs.existsSync(titleFile)) {
      try {
        const t = JSON.parse(fs.readFileSync(titleFile, 'utf8'));
        if (typeof t.customTitle === 'string') title = t.customTitle;
      } catch {
        // ignore
      }
    }
    if (root && !isWithinRoot(cwd, root)) continue;
    out.push({ providerSessionId: id, cwd, title, startedAt, lastActivityAt: new Date(f.mtime).toISOString(), version, file: f.file, bytes: f.size });
  }
  return out;
}

export function readClaudeSessionExcerpt(sessionId: string, maxTurns = 40): SessionExcerpt | undefined {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) return undefined;
  const root = claudeProjectsDir();
  if (!fs.existsSync(root)) return undefined;
  let file: string | undefined;
  for (const dir of fs.readdirSync(root)) {
    const candidate = path.join(root, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) {
      file = candidate;
      break;
    }
  }
  if (!file) return undefined;
  const st = fs.statSync(file);
  const cap = 6 * 1024 * 1024;
  const text = st.size > cap ? fs.readFileSync(file).subarray(0, cap).toString('utf8') : fs.readFileSync(file, 'utf8');
  const turns: SessionExcerpt['turns'] = [];
  let records = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    records++;
    if (turns.length >= maxTurns) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.type === 'user' && rec.message?.role === 'user') {
        const t = firstText(rec.message.content);
        if (t && !t.startsWith('<') && !t.startsWith('[')) turns.push({ role: 'user', at: rec.timestamp, text: t.slice(0, 400) });
      } else if (rec.type === 'assistant' && rec.message?.role === 'assistant') {
        const t = firstText(rec.message.content);
        if (t) turns.push({ role: 'assistant', at: rec.timestamp, text: t.slice(0, 400) });
      }
    } catch {
      // skip
    }
  }
  return { providerSessionId: sessionId, records, turns, truncated: st.size > cap || turns.length >= maxTurns };
}

export interface ClaudeLiveSession {
  providerSessionId: string;
  title?: string;
  cwd?: string;
  status?: string;
  startedAt?: string;
  pid?: number;
  kind?: string;
}

export async function discoverClaude(binary: string, verified: Partial<Record<ProviderCapability['key'], { verifiedAt: string; evidence: string }>>, resolved?: ResolvedBinary | null): Promise<ProviderStatus> {
  const checkedAt = nowIso();
  const notes: string[] = [];
  // null is an authoritative miss from the asynchronous lookup.
  const bin = resolved === undefined ? resolveBinary(binary) : resolved;
  const caps: ProviderCapability[] = [];
  let version: string | undefined;
  let available = false;
  let live: ClaudeLiveSession[] | undefined;

  if (!bin) {
    caps.push({ key: 'availability', label: 'Installed', status: 'unavailable', detail: `"${binary}" isn’t installed on this PC. Install it, then click Check again in Set up.`, checkedAt });
  } else {
    const r = await runCli(bin, ['--version'], { timeoutMs: 20000 });
    if (r.ok) {
      version = r.stdout.trim().split('\n')[0];
      available = true;
      caps.push({ key: 'availability', label: 'Installed', status: 'verified', detail: `Found version ${version}`, evidence: r.command, checkedAt });
    } else {
      caps.push({ key: 'availability', label: 'Installed', status: 'unavailable', detail: `"${r.command}" failed: ${(r.stderr || r.stdout).trim().slice(0, 300) || 'no output'}`, evidence: r.command, checkedAt });
    }
  }

  if (available && bin) {
    const r = await runCli(bin, ['agents', '--json', '--all'], { timeoutMs: 25000 });
    if (r.ok) {
      try {
        const arr = JSON.parse(r.stdout) as any[];
        live = arr.map((a) => ({ providerSessionId: String(a.sessionId ?? ''), title: a.name, cwd: a.cwd, status: a.status, startedAt: a.startedAt ? new Date(a.startedAt).toISOString() : undefined, pid: a.pid, kind: a.kind }));
        caps.push({ key: 'discovery', label: 'See its open conversations', status: 'verified', detail: `${live.length} open conversation${live.length === 1 ? '' : 's'} found.`, evidence: r.command, checkedAt });
      } catch {
        caps.push({ key: 'discovery', label: 'See its open conversations', status: 'unavailable', detail: 'Claude Code gave an answer Lattice Aspect couldn’t read.', evidence: r.command, checkedAt });
      }
    } else {
      caps.push({ key: 'discovery', label: 'See its open conversations', status: 'unavailable', detail: `${r.command} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`, evidence: r.command, checkedAt });
    }
  } else {
    caps.push({ key: 'discovery', label: 'See its open conversations', status: 'unavailable', detail: 'Claude Code isn’t installed.', checkedAt });
  }

  const projDir = claudeProjectsDir();
  if (fs.existsSync(projDir)) {
    const n = listClaudeSessions(5).length;
    caps.push({ key: 'session-history', label: 'Read past conversations', status: 'verified', detail: `Lattice Aspect can read them in ${projDir} (${n > 0 ? 'recent conversations found' : 'none yet'}).`, evidence: projDir, checkedAt });
  } else {
    caps.push({ key: 'session-history', label: 'Read past conversations', status: 'unavailable', detail: `${projDir} not found.`, checkedAt });
  }

  const unverifiedDetail = (what: string) =>
    available ? `${what} Not tried on this PC yet, because trying it would use your plan. It's marked as working after your first message to an agent here.` : 'Claude Code isn’t installed.';
  const startVerified = verified['start-session'];
  caps.push({
    key: 'start-session',
    label: 'Start an agent (no window, read-only)',
    status: !available ? 'unavailable' : startVerified ? 'verified' : 'implemented-unverified',
    detail: startVerified ? `Verified ${startVerified.verifiedAt}: ${startVerified.evidence}` : unverifiedDetail('`claude -p --output-format stream-json --permission-mode manual --permission-prompts none` with write tools denied and the packet on stdin.'),
    evidence: 'claude -p --output-format stream-json --permission-mode manual --permission-prompts none --disallowedTools Edit,Write,NotebookEdit --setting-sources user',
    checkedAt,
  });
  const sendVerified = verified['send-message'];
  caps.push({
    key: 'send-message',
    label: 'Send a message to an agent',
    status: !available ? 'unavailable' : sendVerified ? 'verified' : 'implemented-unverified',
    detail: sendVerified ? `Verified ${sendVerified.verifiedAt}: ${sendVerified.evidence}` : unverifiedDetail('`claude -p --resume <session-id>` appends a turn to a session this app started.'),
    evidence: 'claude -p --resume <id>',
    checkedAt,
  });
  caps.push({
    key: 'resume',
    label: 'Continue in a terminal',
    status: available ? 'implemented-unverified' : 'unavailable',
    detail: available ? 'You continue it yourself with `claude --resume <id>` in a terminal, or `claude --desktop --resume <id>`. The app shows the exact command but doesn’t control the Claude app.' : 'Claude Code isn’t installed.',
    evidence: 'claude --resume <id>',
    checkedAt,
  });
  caps.push({
    key: 'stop',
    label: 'Stop',
    status: available ? 'implemented-unverified' : 'unavailable',
    detail: 'Lattice Aspect can stop only the conversations it started. It never stops conversations it only found.',
    checkedAt,
  });
  notes.push('Lattice Aspect can’t control conversations in the Claude app. It only reads them.');
  notes.push('Nested-session environment markers are removed from the managed child so the headless CLI can start from inside another session.');

  return {
    provider: 'claude',
    displayName: 'Claude Code',
    available,
    version,
    binaryPath: bin?.path,
    checkedAt,
    capabilities: caps,
    liveSessions: live,
    notes,
  };
}
