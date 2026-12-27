import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ActivityCategory, ActivityEvent, ActivityProvider, ActivityStatus, ActivityTarget } from '../../shared/activity.js';
import { activityLine } from '../../shared/activity.js';
import { redactSecrets } from '../agents/redact.js';
import { fileTarget, pathKey, projectOf, remotePath, validatePath, worktreeOf, type ProjectRoots } from './paths.js';

/**
 * Turns one provider record into observations about operations, keyed by stable ids, so the same record read twice
 * (a re-poll, a reconnect, the stream and the transcript of one turn) changes nothing. Formats were read from this
 * machine's own stores on 2026-10-07 (Claude Code 2.1.289, Codex 0.161; docs/LIVE-ACTIVITY.md). Every rule errs towards
 * saying less: a call without a result is "requested", a search's hits are a count, a proposed edit is "pending" until
 * the provider's own record says it was applied, and a command's exit 0 is "ended without error", nothing more.
 */

export interface Observation {
  id: string;
  provider: ActivityProvider;
  sessionId: string;
  sessionKey: string;
  /** call: the request. result: its outcome. full: both at once (a typed item). transition: a turn or state change. */
  phase: 'call' | 'result' | 'full' | 'transition';
  category: ActivityCategory;
  operation: string;
  status: ActivityStatus;
  at?: string;
  endedAt?: string;
  target?: ActivityTarget;
  change?: ActivityEvent['change'];
  exitCode?: number;
  durationMs?: number;
  error?: string;
  turnId?: string;
  callId?: string;
  sidechain?: boolean;
  transition?: ActivityEvent['transition'];
  basis?: ActivityEvent['basis'];
  source: { kind: ActivityEvent['source']['kind']; offset?: number; eventId?: string; subagent?: string };
}

export interface ParseContext {
  provider: ActivityProvider;
  sessionId: string;
  sessionKey: string;
  roots: ProjectRoots;
  source: 'transcript' | 'stream' | 'daemon';
  /** A Claude sub-agent's own transcript. */
  subagent?: string;
  /** The session's folder when records do not carry one (Codex: from session_meta, read once). */
  cwd?: string;
  /** When the record carries no time of its own (stream lines). */
  now: string;
}

interface CallInfo {
  ids: string[];
  category: ActivityCategory | 'quiet';
  operation: string;
  at?: string;
  offset?: number;
  eventId?: string;
  target?: ActivityTarget;
  turnId?: string;
  /** A result has been seen. */
  done?: boolean;
}

/** What one source remembers between reads: open calls (for their results), the turn, the folder, sub-agent links. */
export class SessionState {
  cwd?: string;
  turnId?: string;
  readonly calls = new Map<string, CallInfo>();
  /** Claude: a sub-agent's id → where its parent launched it (the Agent call), so the conversation opens there. */
  readonly agentLinks = new Map<string, { offset?: number; eventId?: string }>();

  remember(callId: string, info: CallInfo): void {
    if (this.calls.size >= 4000) this.calls.delete(this.calls.keys().next().value!);
    this.calls.set(callId, info);
  }
}

// ---------------------------------------------------------------- small helpers

const TEXT_CAP = 300;
const ERROR_CAP = 220;
const CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;

const clean = (s: unknown, max = TEXT_CAP): string => {
  const t = redactSecrets(String(s ?? '').replace(/\s+/g, ' ').trim());
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const hash = (s: string, n = 12) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
const isoOf = (v: unknown): string | undefined => {
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e11) return new Date(v).toISOString();
  return undefined;
};
const okId = (v: unknown): string | undefined => (typeof v === 'string' && CALL_ID_RE.test(v) ? v : undefined);

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && typeof b === 'object' && typeof (b as any).text === 'string' ? (b as any).text : '')).join('\n');
}

/** A command's text, redacted and shortened, and the folder a leading `cd` moves it to (named in the command itself). */
export function commandTarget(command: unknown, recordCwd: string | undefined, roots: ProjectRoots): ActivityTarget {
  const text = Array.isArray(command) ? command.filter((x) => typeof x === 'string').join(' ') : typeof command === 'string' ? command : '';
  const unwrapped = text.replace(/^(?:(?:pwsh|powershell)(?:\.exe)?\s+(?:-NoProfile\s+)?-Command\s+|(?:ba)?sh\s+-l?c\s+)(["'])([\s\S]*)\1$/i, '$2');
  const cd = /^\s*(?:cd|Set-Location|pushd)\s+(?:-LiteralPath\s+|-Path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;|\|\|)/i.exec(unwrapped);
  let cwd = recordCwd ? validatePath(recordCwd, undefined) : undefined;
  let cwdFrom: 'record' | 'command' | undefined = cwd?.ok ? 'record' : undefined;
  if (cd) {
    const named = validatePath(cd[1] ?? cd[2] ?? cd[3], recordCwd);
    if (named.ok) {
      cwd = named;
      cwdFrom = 'command';
    }
  }
  const at = cwd?.ok ? cwd.path : undefined;
  const wt = at ? worktreeOf(at, true) : undefined;
  const projectId = at ? projectOf(at, wt, roots) : undefined;
  return { kind: 'command', command: clean(unwrapped, 400) || '(empty command)', ...(at ? { cwd: at } : {}), ...(cwdFrom === 'command' ? { cwdFrom } : {}), ...(wt ? { worktree: wt } : {}), ...(projectId ? { projectId } : {}) };
}

/** A search scope: a file when the provider pointed at one, else a folder (the session's own when none was named). */
function searchTarget(rawPath: unknown, pattern: unknown, cwd: string | undefined, roots: ProjectRoots): ActivityTarget {
  const where = typeof rawPath === 'string' && rawPath.trim() ? rawPath : cwd;
  let isFile = false;
  const v = validatePath(where, cwd);
  // a network or device path is never looked up (paths.ts remotePath): a search of one is taken as a folder
  if (v.ok && !remotePath(v.path)) {
    try {
      isFile = fs.statSync(v.path).isFile();
    } catch {
      isFile = false;
    }
  }
  const t = fileTarget(where, cwd, roots, isFile ? 'file' : 'directory');
  return { ...t, ...(typeof pattern === 'string' && pattern ? { pattern: clean(pattern, 160) } : {}) };
}

/** Wording a provider uses when a permission rule or the user refused a tool. */
const DECLINED_RE = /doesn['’]t want to (proceed|take this action)|user (rejected|denied|declined)|permission to use [\s\S]{0,80} (was|has been) denied|was blocked by|denied by (a )?(hook|policy|rule|permission)|haven['’]t granted it yet|not allowed to|requires? (your )?(approval|permission)|operation was rejected/i;
const INTERRUPTED_RE = /^\s*\[Request interrupted/i;

// ---------------------------------------------------------------- merging

const RANK: Record<ActivityStatus, number> = { requested: 0, running: 1, unknown: 2, background: 3, succeeded: 4, completed: 4, failed: 4, declined: 4, interrupted: 4 };
const APPLIED_RANK = { pending: 0, unknown: 1, confirmed: 2, failed: 2, declined: 2 } as const;

/**
 * Fold an observation into the event it is about. Lifecycles only move forward: a call re-read after its result does
 * not reopen it, and "no result recorded" gives way when a result does turn up. Returns undefined when nothing changed.
 */
export function mergeEvent(prev: ActivityEvent | undefined, o: Observation, now: string, opts: { late?: boolean } = {}): ActivityEvent | undefined {
  if (!prev) {
    const ev: ActivityEvent = {
      id: o.id,
      rev: 1,
      provider: o.provider,
      sessionId: o.sessionId,
      sessionKey: o.sessionKey,
      ...(o.sidechain ? { sidechain: true } : {}),
      ...(o.turnId ? { turnId: o.turnId } : {}),
      ...(o.callId ? { callId: o.callId } : {}),
      category: o.category,
      operation: o.operation,
      status: o.status,
      ...(o.change ? { change: o.change } : {}),
      target: o.target ?? { kind: 'none' },
      ...(o.exitCode !== undefined ? { exitCode: o.exitCode } : {}),
      ...(o.durationMs !== undefined ? { durationMs: o.durationMs } : {}),
      at: o.at ?? o.endedAt ?? now,
      ...(o.endedAt ? { endedAt: o.endedAt } : {}),
      observedAt: now,
      updatedAt: now,
      ...(opts.late ? { late: true } : {}),
      source: { kind: o.source.kind, ...(o.phase === 'result' ? { resultOffset: o.source.offset } : { offset: o.source.offset }), ...(o.source.eventId ? { eventId: o.source.eventId } : {}), ...(o.source.subagent ? { subagent: o.source.subagent } : {}) },
      basis: o.basis ?? 'observed',
      attribution: 'provider',
      coverage: o.phase === 'call' ? 'call-only' : o.phase === 'result' ? 'result-only' : o.phase === 'transition' ? 'transition' : 'complete',
      summary: '',
      ...(o.error ? { error: o.error } : {}),
      ...(o.transition ? { transition: o.transition } : {}),
    };
    if (ev.source.offset === undefined) delete ev.source.offset;
    if (ev.source.resultOffset === undefined) delete ev.source.resultOffset;
    ev.summary = activityLine(ev);
    return ev;
  }
  const next: ActivityEvent = structuredClone(prev);
  // status: forward only; a later typed result may replace an earlier one
  if (RANK[o.status] > RANK[next.status] || (RANK[o.status] === 4 && RANK[next.status] === 4 && (o.phase === 'result' || o.phase === 'full'))) next.status = o.status;
  if (o.change) {
    const was = next.change ?? { proposed: false, applied: 'pending' as const };
    const applied = APPLIED_RANK[o.change.applied] > APPLIED_RANK[was.applied] || (APPLIED_RANK[o.change.applied] === 2 && (o.phase === 'result' || o.phase === 'full')) ? o.change.applied : was.applied;
    const lines = o.change.lines ?? was.lines;
    next.change = { proposed: was.proposed || o.change.proposed, applied, ...((o.change.kind ?? was.kind) ? { kind: o.change.kind ?? was.kind } : {}), ...(lines ? { lines } : {}) };
  }
  if (o.target && (!next.target.path || next.target.kind === 'none') && (o.target.path || o.target.command)) next.target = o.target;
  else if (o.target?.matches !== undefined && next.target.matches === undefined) next.target = { ...next.target, matches: o.target.matches };
  if (o.at && (o.phase === 'call' || o.phase === 'full') && o.at < next.at) next.at = o.at;
  if (o.endedAt && (!next.endedAt || o.endedAt > next.endedAt)) next.endedAt = o.endedAt;
  if (o.exitCode !== undefined) next.exitCode = o.exitCode;
  if (o.durationMs !== undefined) next.durationMs = o.durationMs;
  if (o.error) next.error = o.error;
  if (o.turnId && !next.turnId) next.turnId = o.turnId;
  if (o.callId && !next.callId) next.callId = o.callId;
  if (o.transition) next.transition = o.transition;
  if (o.basis === 'observed' && next.basis !== 'observed') next.basis = 'observed';
  // coverage: a call and a result make it complete
  if ((next.coverage === 'call-only' && (o.phase === 'result' || o.phase === 'full')) || (next.coverage === 'result-only' && (o.phase === 'call' || o.phase === 'full'))) next.coverage = 'complete';
  // where the evidence is: a transcript offset beats a stream's (the conversation can open there)
  const src = next.source;
  if (o.source.kind === 'transcript' && src.kind !== 'transcript') {
    src.alsoSeen = [...new Set([...(src.alsoSeen ?? []), src.kind as 'stream' | 'daemon'])];
    src.kind = 'transcript';
  } else if (o.source.kind !== src.kind && o.source.kind !== 'live-status') src.alsoSeen = [...new Set([...(src.alsoSeen ?? []), o.source.kind as 'transcript' | 'stream' | 'daemon'])];
  if (o.source.offset !== undefined) {
    // a typed record arriving after its call (Codex's change record after the patch call) is where the outcome is
    if (o.phase === 'result' || (o.phase === 'full' && src.offset !== undefined && src.offset !== o.source.offset)) src.resultOffset ??= o.source.offset;
    else if (src.offset === undefined) {
      src.offset = o.source.offset;
      if (o.source.eventId) src.eventId = o.source.eventId;
    }
  }
  if (o.source.subagent && !src.subagent) src.subagent = o.source.subagent;
  if (JSON.stringify(next) === JSON.stringify(prev)) return undefined;
  next.rev = prev.rev + 1;
  next.updatedAt = now;
  next.summary = activityLine(next);
  return next;
}

// ---------------------------------------------------------------- Claude

const CLAUDE_READ = new Set(['Read', 'NotebookRead']);
const CLAUDE_EDIT = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const CLAUDE_COMMAND = new Set(['Bash', 'PowerShell']);
const CLAUDE_SUBAGENT = new Set(['Agent', 'Task']);
const CLAUDE_INJECTED = /^<(system-reminder|task-notification|ide_|user-prompt-submit-hook|local-command|command-name|command-message|bash-|cross-session)/;

function claudeCall(name: string, input: any, cwd: string | undefined, roots: ProjectRoots): { category: ActivityCategory | 'quiet'; target?: ActivityTarget; change?: ActivityEvent['change'] } {
  if (CLAUDE_READ.has(name)) return { category: 'read', target: fileTarget(input?.file_path ?? input?.notebook_path, cwd, roots) };
  if (CLAUDE_EDIT.has(name)) return { category: 'edit', target: fileTarget(input?.file_path ?? input?.notebook_path, cwd, roots), change: { proposed: true, applied: 'pending', kind: name === 'Write' ? undefined : 'update' } };
  if (name === 'Grep') return { category: 'search', target: searchTarget(input?.path, [input?.pattern, input?.glob ? `(${input.glob})` : ''].filter(Boolean).join(' '), cwd, roots) };
  if (name === 'Glob') return { category: 'search', target: searchTarget(input?.path, input?.pattern, cwd, roots) };
  if (name === 'LS') return { category: 'search', target: searchTarget(input?.path, undefined, cwd, roots) };
  if (CLAUDE_COMMAND.has(name)) return { category: 'command', target: commandTarget(input?.command, cwd, roots) };
  if (CLAUDE_SUBAGENT.has(name)) return { category: 'tool', target: { kind: 'none', command: clean(input?.description ?? input?.subagent_type ?? 'sub-agent', 120) } };
  return { category: 'quiet' };
}

/** What a Claude tool result says about its call, from is_error, its text and the record's typed toolUseResult. */
function claudeOutcome(info: CallInfo, block: any, tur: any): Pick<Observation, 'status' | 'change' | 'exitCode' | 'error' | 'durationMs'> & { matches?: number } {
  const text = blocksText(block?.content);
  const isError = block?.is_error === true;
  const t = tur && typeof tur === 'object' ? tur : undefined;
  if (isError) {
    const status: ActivityStatus = INTERRUPTED_RE.test(text) ? 'interrupted' : DECLINED_RE.test(text) ? 'declined' : 'failed';
    const exit = /^\s*Exit code (\d{1,5})/m.exec(text);
    return {
      status,
      error: clean(text.replace(/<\/?tool_use_error>/g, ''), ERROR_CAP),
      ...(exit ? { exitCode: Number(exit[1]) } : {}),
      ...(info.category === 'edit' ? { change: { proposed: true, applied: status === 'declined' ? 'declined' : status === 'interrupted' ? 'unknown' : 'failed' } } : {}),
    };
  }
  if (info.category === 'command') {
    if (t?.interrupted === true) return { status: 'interrupted' };
    if (typeof t?.backgroundTaskId === 'string') return { status: 'background' };
    return { status: 'succeeded' };
  }
  if (info.category === 'edit') {
    const lines = claudeLines(t);
    return { status: 'succeeded', change: { proposed: true, applied: 'confirmed', ...(t?.type === 'create' ? { kind: 'add' } : { kind: 'update' }), ...(lines ? { lines } : {}) } };
  }
  if (info.category === 'search') {
    const n = typeof t?.numFiles === 'number' ? t.numFiles : Array.isArray(t?.filenames) ? t.filenames.length : undefined;
    return { status: 'succeeded', ...(n !== undefined ? { matches: n } : {}) };
  }
  if (info.category === 'tool') return { status: 'completed', ...(typeof t?.totalDurationMs === 'number' ? { durationMs: t.totalDurationMs } : {}) };
  return { status: 'succeeded' };
}

/** Lines added and removed in a unified diff (its file headers and hunk headers excluded). */
export function diffLines(text: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  let inHunk = !/^@@/m.test(text);
  for (const l of text.split('\n')) {
    if (l.startsWith('@@')) inHunk = true;
    else if (l.startsWith('diff --git ')) inHunk = false;
    else if (!inHunk && (l.startsWith('+++') || l.startsWith('---'))) continue;
    else if (l.startsWith('+')) add++;
    else if (l.startsWith('-')) del++;
  }
  return { add, del };
}

const contentLines = (c: string) => (c ? c.split('\n').length - (c.endsWith('\n') ? 1 : 0) : 0);

/** Claude's record of an applied change: its structured patch's +/- lines, or a created file's lines. Counts only. */
function claudeLines(t: any): { add: number; del: number } | undefined {
  if (!t || typeof t !== 'object') return undefined;
  if (Array.isArray(t.structuredPatch) && t.structuredPatch.length) {
    let add = 0;
    let del = 0;
    for (const h of t.structuredPatch.slice(0, 500)) {
      for (const l of Array.isArray(h?.lines) ? h.lines : []) {
        if (typeof l !== 'string') continue;
        if (l.startsWith('+')) add++;
        else if (l.startsWith('-')) del++;
      }
    }
    return { add, del };
  }
  if (t.type === 'create' && typeof t.content === 'string') return { add: contentLines(t.content), del: 0 };
  return undefined;
}

/** Codex's record of one file's change: its unified diff, or an added or deleted file's content. Counts only. */
function codexLines(v: any, kind: string): { add: number; del: number } | undefined {
  const diff = v?.unified_diff ?? v?.diff ?? v?.kind?.unified_diff;
  if (typeof diff === 'string' && diff) return diffLines(diff);
  if (typeof v?.content === 'string') return kind === 'delete' ? { add: 0, del: contentLines(v.content) } : kind === 'add' ? { add: contentLines(v.content), del: 0 } : undefined;
  return undefined;
}

/** A result whose call came before observation began: what the typed toolUseResult shows it was. */
function claudeResultOnly(tur: any, cwd: string | undefined, roots: ProjectRoots): { category: ActivityCategory; operation: string; target: ActivityTarget } | undefined {
  if (!tur || typeof tur !== 'object') return undefined;
  if (tur.file && typeof tur.file.filePath === 'string') return { category: 'read', operation: 'Read', target: fileTarget(tur.file.filePath, cwd, roots) };
  if (typeof tur.filePath === 'string' && ('structuredPatch' in tur || 'oldString' in tur)) return { category: 'edit', operation: 'oldString' in tur ? 'Edit' : 'Write', target: fileTarget(tur.filePath, cwd, roots) };
  if ('stdout' in tur && 'stderr' in tur) return { category: 'command', operation: 'Bash', target: { kind: 'command', command: '(command recorded before observation began)' } };
  if (Array.isArray(tur.filenames) && typeof tur.numFiles === 'number') return { category: 'search', operation: 'Grep' in tur ? 'Grep' : 'Search', target: { kind: 'directory', unresolved: 'search recorded before observation began' } };
  return undefined;
}

/** One Claude transcript (or stream-json) record → observations. */
export function parseClaude(rec: any, offset: number | undefined, ctx: ParseContext, st: SessionState): Observation[] {
  if (!rec || typeof rec !== 'object') return [];
  const out: Observation[] = [];
  const at = isoOf(rec.timestamp) ?? (ctx.source === 'transcript' ? undefined : ctx.now);
  if (typeof rec.cwd === 'string' && rec.cwd) st.cwd = rec.cwd;
  const cwd = st.cwd ?? ctx.cwd;
  const side = rec.isSidechain === true || !!ctx.subagent;
  const base = { provider: ctx.provider, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, ...(side ? { sidechain: true } : {}) };
  const src = (i?: number) => ({ kind: ctx.source, ...(offset !== undefined ? { offset } : {}), ...(offset !== undefined && i !== undefined && !ctx.subagent ? { eventId: `${offset}:${i}` } : {}), ...(ctx.subagent ? { subagent: ctx.subagent } : {}) });
  const turnEvent = (key: string, to: string, status: ActivityStatus, extra: Partial<Observation> = {}): Observation => ({
    ...base,
    id: `${ctx.sessionKey}:turn:${key}`,
    phase: 'transition',
    category: 'turn',
    operation: 'turn',
    status,
    ...(at ? { at } : {}),
    transition: { to },
    ...(st.turnId ? { turnId: st.turnId } : {}),
    source: src(0),
    ...extra,
  });
  const recKey = okId(rec.uuid) ?? (offset !== undefined ? `o${offset}` : hash(JSON.stringify(rec).slice(0, 2000)));

  if (rec.type === 'assistant') {
    const m = rec.message ?? {};
    if (rec.isApiErrorMessage) {
      out.push(turnEvent(`error:${recKey}`, 'error', 'failed', { error: clean(blocksText(m.content) || 'API error', ERROR_CAP), target: { kind: 'none', command: clean(typeof rec.error === 'string' ? rec.error : rec.apiErrorStatus ?? 'API error', 60) } }));
      return out;
    }
    const content = Array.isArray(m.content) ? m.content : [];
    content.forEach((b: any, i: number) => {
      if (b?.type !== 'tool_use') return;
      const name = String(b.name ?? 'tool').slice(0, 80);
      const callId = okId(b.id);
      const cls = claudeCall(name, b.input, cwd, ctx.roots);
      const id = `${ctx.sessionKey}:${callId ?? `x${hash(`${recKey}:${i}:${name}`)}`}`;
      const info: CallInfo = { ids: [id], category: cls.category, operation: name, ...(at ? { at } : {}), ...(offset !== undefined ? { offset } : {}), ...(offset !== undefined && !ctx.subagent ? { eventId: `${offset}:${i}` } : {}), ...(cls.target ? { target: cls.target } : {}), ...(st.turnId ? { turnId: st.turnId } : {}) };
      if (callId) st.remember(callId, info);
      if (cls.category === 'quiet') return;
      out.push({ ...base, id, phase: 'call', category: cls.category, operation: name, status: 'requested', ...(at ? { at } : {}), ...(cls.target ? { target: cls.target } : {}), ...(cls.change ? { change: cls.change } : {}), ...(callId ? { callId } : {}), ...(st.turnId ? { turnId: st.turnId } : {}), source: src(i) });
    });
    return out;
  }

  if (rec.type === 'user') {
    // a message another session sent in (Agentic OS's relay included) starts a turn here
    if (rec.isMeta && rec.origin?.kind === 'peer') {
      st.turnId = recKey;
      out.push(turnEvent(recKey, 'started', 'completed', { target: { kind: 'none', command: `message from ${clean(rec.origin.name ?? 'another session', 60)}` } }));
      return out;
    }
    if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return out;
    const c = rec.message?.content;
    const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
    const tur = rec.toolUseResult ?? rec.tool_use_result;
    let prompt = false;
    blocks.forEach((b: any, i: number) => {
      if (b?.type === 'text' && typeof b.text === 'string') {
        const s = b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
        if (!s || CLAUDE_INJECTED.test(s)) return;
        if (INTERRUPTED_RE.test(s)) {
          // calls of this turn that never got a result were cut off
          for (const [callId, info] of st.calls) {
            if (info.done || info.turnId !== st.turnId || info.category === 'quiet') continue;
            info.done = true;
            for (const id of info.ids) out.push({ ...base, id, phase: 'result', category: info.category, operation: info.operation, status: 'interrupted', ...(at ? { endedAt: at } : {}), callId, source: src(i) });
          }
          out.push(turnEvent(`int:${recKey}`, 'interrupted', 'interrupted'));
          return;
        }
        prompt = true;
      } else if (b?.type === 'tool_result') {
        const callId = okId(b.tool_use_id);
        const info = callId ? st.calls.get(callId) : undefined;
        if (info) {
          info.done = true;
          if (typeof tur?.agentId === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(tur.agentId)) st.agentLinks.set(tur.agentId, { offset: info.offset, eventId: info.eventId });
          const res = claudeOutcome(info, b, tur);
          if (info.category === 'quiet') {
            // other tools are recorded only when they fail: a refusal or error is relevant, routine success is noise
            if (res.status !== 'failed' && res.status !== 'declined') return;
            out.push({ ...base, id: info.ids[0]!, phase: 'full', category: 'tool', operation: info.operation, status: res.status, ...(info.at ? { at: info.at } : {}), ...(at ? { endedAt: at } : {}), ...(res.error ? { error: res.error } : {}), callId: callId!, ...(info.turnId ? { turnId: info.turnId } : {}), target: { kind: 'none' }, source: { kind: ctx.source, ...(info.offset !== undefined ? { offset: info.offset } : {}), ...(info.eventId ? { eventId: info.eventId } : {}), ...(ctx.subagent ? { subagent: ctx.subagent } : {}) } });
            return;
          }
          for (const id of info.ids)
            out.push({
              ...base,
              id,
              phase: 'result',
              category: info.category,
              operation: info.operation,
              status: res.status,
              ...(at ? { endedAt: at } : {}),
              ...(res.change ? { change: res.change } : {}),
              ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
              ...(res.durationMs !== undefined ? { durationMs: res.durationMs } : {}),
              ...(res.error ? { error: res.error } : {}),
              ...(res.matches !== undefined && info.target ? { target: { ...info.target, matches: res.matches } } : {}),
              callId: callId!,
              source: src(i),
            });
          return;
        }
        // the call came before this source was first read: what the result itself shows
        const only = claudeResultOnly(tur, cwd, ctx.roots);
        if (!only || !callId) return;
        const res = claudeOutcome({ ids: [], category: only.category, operation: only.operation }, b, tur);
        out.push({ ...base, id: `${ctx.sessionKey}:${callId}`, phase: 'result', category: only.category, operation: only.operation, status: res.status, ...(at ? { at, endedAt: at } : {}), target: only.target, ...(res.change ? { change: res.change } : {}), ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}), ...(res.error ? { error: res.error } : {}), callId, source: src(i) });
      }
    });
    if (prompt && !side) {
      st.turnId = recKey;
      out.push(turnEvent(recKey, 'started', 'completed'));
    }
    return out;
  }

  if (rec.type === 'system') {
    if (rec.subtype === 'compact_boundary') out.push(turnEvent(`compact:${recKey}`, 'compacted', 'completed'));
    else if (rec.subtype === 'stop_hook_summary') out.push(turnEvent(`end:${recKey}`, 'ended', 'completed'));
    else if (rec.level === 'error' && typeof rec.content === 'string') out.push(turnEvent(`error:${recKey}`, 'error', 'failed', { error: clean(rec.content, ERROR_CAP) }));
  }
  return out;
}

// ---------------------------------------------------------------- Codex

const CODEX_COMMAND = new Set(['shell', 'shell_command', 'exec_command', 'container.exec', 'local_shell']);

/** Codex's patch text: the files it names, as written (relative to the thread's folder, or absolute). */
export function patchFiles(patch: string): Array<{ path: string; kind: 'add' | 'update' | 'delete' | 'move'; moveTo?: string }> {
  const out: Array<{ path: string; kind: 'add' | 'update' | 'delete' | 'move'; moveTo?: string }> = [];
  for (const line of patch.split('\n')) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+?)\s*$/.exec(line);
    if (m) out.push({ path: m[2]!, kind: m[1]!.toLowerCase() as 'add' | 'update' | 'delete' });
    const mv = /^\*\*\* Move to: (.+?)\s*$/.exec(line);
    if (mv && out.length) Object.assign(out[out.length - 1]!, { kind: 'move', moveTo: mv[1]! });
    if (out.length >= 200) break;
  }
  return out;
}

/** One file of a multi-file change: the call id plus the canonical path, so the call and Codex's change record agree. */
export function fileEventId(sessionKey: string, callId: string, target: ActivityTarget, index: number): string {
  return `${sessionKey}:${callId}#${target.path ? hash(pathKey(target.path), 10) : `u${index}`}`;
}

/** "Exit code: N" first line (shell_command), or {"metadata":{"exit_code":N}} (older shell). */
export function codexExit(output: unknown): { exitCode?: number; durationMs?: number; text: string } {
  let text = typeof output === 'string' ? output : blocksText(output);
  try {
    if (text.trimStart().startsWith('{')) {
      const o = JSON.parse(text);
      if (o && typeof o === 'object') {
        const code = o.metadata?.exit_code;
        return { ...(typeof code === 'number' ? { exitCode: code } : {}), ...(typeof o.metadata?.duration_seconds === 'number' ? { durationMs: Math.round(o.metadata.duration_seconds * 1000) } : {}), text: typeof o.output === 'string' ? o.output : text };
      }
    }
  } catch {
    // plain text
  }
  text = text.slice(0, 20000);
  const exit = /^\s*Exit code:\s*(-?\d{1,6})/m.exec(text);
  const wall = /^\s*Wall time:\s*([\d.]+)\s*seconds?/m.exec(text);
  return { ...(exit ? { exitCode: Number(exit[1]) } : {}), ...(wall ? { durationMs: Math.round(Number(wall[1]) * 1000) } : {}), text };
}

const durationOf = (d: any): number | undefined => (d && typeof d === 'object' && typeof d.secs === 'number' ? Math.round(d.secs * 1000 + (typeof d.nanos === 'number' ? d.nanos / 1e6 : 0)) : typeof d === 'number' ? d : undefined);

/** A command item's own status (rollout: completed/failed; daemon: inProgress/completed/failed/declined) with its exit code. */
function itemStatus(status: unknown, exit: unknown): ActivityStatus {
  const s = String(status ?? '').toLowerCase();
  if (s === 'inprogress' || s === 'in_progress' || s === 'running') return 'running';
  if (s === 'declined' || s === 'rejected') return 'declined';
  if (typeof exit === 'number') return exit === 0 ? 'succeeded' : 'failed';
  if (s === 'failed') return 'failed';
  if (s === 'completed') return 'completed';
  return 'unknown';
}

/** Codex's change kinds, from a rollout ({type}) or the daemon ({kind:{type}}). */
function changeKind(v: any): 'add' | 'update' | 'delete' | 'move' {
  const t = String(v?.type ?? v?.kind?.type ?? v?.kind ?? 'update').toLowerCase();
  if (v?.move_path || v?.kind?.move_path) return 'move';
  return t === 'add' || t === 'delete' ? t : 'update';
}

/** A Codex item (rollout item_completed, or a daemon item notification) → observations. */
export function codexItem(item: any, ctx: ParseContext, st: SessionState, info: { at?: string; endedAt?: string; turnId?: string; offset?: number; started?: boolean }): Observation[] {
  if (!item || typeof item !== 'object') return [];
  const type = String(item.type ?? '').replace(/_/g, '').toLowerCase();
  const id = okId(item.id);
  if (!id) return [];
  const base = { provider: ctx.provider, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey };
  const source = { kind: ctx.source, ...(info.offset !== undefined ? { offset: info.offset } : {}) };
  const turnId = info.turnId ?? st.turnId;
  const t0 = info.at;
  const phase = info.started ? 'call' : 'full';
  const out: Observation[] = [];
  if (type === 'commandexecution') {
    const status = info.started ? 'running' : itemStatus(item.status, item.exit_code ?? item.exitCode);
    const exit = item.exit_code ?? item.exitCode;
    const cmdTarget = commandTarget(item.command, typeof item.cwd === 'string' ? item.cwd : st.cwd ?? ctx.cwd, ctx.roots);
    const evId = `${ctx.sessionKey}:${id}`;
    out.push({ ...base, id: evId, phase, category: 'command', operation: 'CommandExecution', status, ...(t0 ? { at: t0 } : {}), ...(info.endedAt && !info.started ? { endedAt: info.endedAt } : {}), target: cmdTarget, ...(typeof exit === 'number' && !info.started ? { exitCode: exit } : {}), ...(durationOf(item.duration ?? item.durationMs) !== undefined && !info.started ? { durationMs: durationOf(item.duration ?? item.durationMs)! } : {}), ...(status === 'failed' && typeof item.stderr === 'string' && item.stderr.trim() ? { error: clean(item.stderr, ERROR_CAP) } : {}), callId: id, ...(turnId ? { turnId } : {}), source });
    // Codex's own classification of the command: a read of a named file is the provider's word, kept as such
    const actions = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : Array.isArray(item.commandActions) ? item.commandActions : [];
    actions.slice(0, 20).forEach((a: any, j: number) => {
      const kind = String(a?.type ?? '').toLowerCase();
      if (!['read', 'search', 'listfiles', 'list_files'].includes(kind) || typeof a.path !== 'string') return;
      const category: ActivityCategory = kind === 'read' ? 'read' : 'search';
      const target = category === 'read' ? fileTarget(a.path, cmdTarget.cwd, ctx.roots) : searchTarget(a.path, a.query, cmdTarget.cwd, ctx.roots);
      out.push({ ...base, id: `${evId}:${category}:${j}`, phase, category, operation: `CommandExecution (${kind})`, status: status === 'succeeded' || status === 'completed' ? 'succeeded' : status, ...(t0 ? { at: t0 } : {}), ...(info.endedAt && !info.started ? { endedAt: info.endedAt } : {}), target, basis: 'provider-parsed', callId: id, ...(turnId ? { turnId } : {}), source });
    });
    return out;
  }
  if (type === 'filechange') {
    const changes: Array<[string, any]> = Array.isArray(item.changes) ? item.changes.filter((c: any) => c && typeof c.path === 'string').map((c: any) => [c.path, c]) : item.changes && typeof item.changes === 'object' ? Object.entries(item.changes) : [];
    const status = info.started ? 'running' : itemStatus(item.status, undefined);
    const applied = status === 'completed' || status === 'succeeded' ? 'confirmed' : status === 'failed' ? 'failed' : status === 'declined' ? 'declined' : status === 'running' ? 'pending' : 'unknown';
    const seen = new Set<string>();
    changes.slice(0, 200).forEach(([p, v], i) => {
      const target = fileTarget(p, st.cwd ?? ctx.cwd, ctx.roots);
      const evId = fileEventId(ctx.sessionKey, id, target, i);
      seen.add(evId);
      const kind = changeKind(v);
      const lines = applied === 'confirmed' ? codexLines(v, kind) : undefined;
      out.push({ ...base, id: evId, phase, category: 'edit', operation: 'FileChange', status: applied === 'confirmed' ? 'succeeded' : status, change: { proposed: true, applied, kind, ...(lines ? { lines } : {}) }, ...(t0 ? { at: t0 } : {}), ...(info.endedAt && !info.started ? { endedAt: info.endedAt } : {}), target, ...(status === 'failed' && typeof item.stderr === 'string' && item.stderr.trim() ? { error: clean(item.stderr, ERROR_CAP) } : {}), callId: id, ...(turnId ? { turnId } : {}), source });
    });
    // files the patch call named that Codex's change record does not list: their outcome is not recorded
    const call = st.calls.get(id);
    if (call && !info.started) for (const other of call.ids) if (!seen.has(other)) out.push({ ...base, id: other, phase: 'result', category: 'edit', operation: call.operation, status: 'unknown', change: { proposed: true, applied: 'unknown' }, ...(info.endedAt ? { endedAt: info.endedAt } : {}), error: "Codex's change record does not list this file", callId: id, source });
    return out;
  }
  if (type === 'imageview' && typeof item.path === 'string') {
    out.push({ ...base, id: `${ctx.sessionKey}:${id}`, phase, category: 'read', operation: 'ImageView', status: info.started ? 'running' : 'succeeded', ...(t0 ? { at: t0 } : {}), target: fileTarget(item.path, st.cwd ?? ctx.cwd, ctx.roots), callId: id, ...(turnId ? { turnId } : {}), source });
    return out;
  }
  if (type === 'mcptoolcall') {
    const status = itemStatus(item.status, undefined);
    if (status !== 'failed' && status !== 'declined') return out;
    out.push({ ...base, id: `${ctx.sessionKey}:${id}`, phase: 'full', category: 'tool', operation: clean(`${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`, 80), status, ...(t0 ? { at: t0 } : {}), ...(info.endedAt ? { endedAt: info.endedAt } : {}), target: { kind: 'none' }, callId: id, ...(turnId ? { turnId } : {}), source });
    return out;
  }
  if (type === 'contextcompaction' && !info.started) {
    out.push({ ...base, id: `${ctx.sessionKey}:turn:compact:${id}`, phase: 'transition', category: 'turn', operation: 'turn', status: 'completed', ...(t0 ? { at: t0 } : {}), transition: { to: 'compacted' }, ...(turnId ? { turnId } : {}), source });
  }
  return out;
}

/** One Codex rollout record → observations. */
export function parseCodex(rec: any, offset: number | undefined, ctx: ParseContext, st: SessionState): Observation[] {
  if (!rec || typeof rec !== 'object') return [];
  const at = isoOf(rec.timestamp) ?? ctx.now;
  const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
  const base = { provider: ctx.provider, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey };
  const source = (i = 0) => ({ kind: ctx.source, ...(offset !== undefined ? { offset, eventId: `${offset}:${i}` } : {}) });
  const out: Observation[] = [];
  switch (rec.type) {
    case 'session_meta':
      if (typeof p.cwd === 'string' && !st.cwd) st.cwd = p.cwd;
      return out;
    case 'turn_context':
      if (typeof p.cwd === 'string') st.cwd = p.cwd;
      return out;
    case 'compacted':
      out.push({ ...base, id: `${ctx.sessionKey}:turn:compact@${hash(at)}`, phase: 'transition', category: 'turn', operation: 'turn', status: 'completed', at, transition: { to: 'compacted' }, ...(st.turnId ? { turnId: st.turnId } : {}), source: source() });
      return out;
    case 'event_msg': {
      const turnId = okId(p.turn_id);
      if (p.type === 'task_started') {
        st.turnId = turnId ?? `@${at}`;
        out.push({ ...base, id: `${ctx.sessionKey}:turn:${st.turnId}`, phase: 'transition', category: 'turn', operation: 'turn', status: 'running', at: isoOf(p.started_at) ?? at, transition: { to: 'started' }, turnId: st.turnId, source: source() });
      } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
        const tid = turnId ?? st.turnId;
        if (!tid) return out;
        const aborted = p.type === 'turn_aborted';
        out.push({ ...base, id: `${ctx.sessionKey}:turn:${tid}`, phase: 'result', category: 'turn', operation: 'turn', status: aborted ? 'interrupted' : 'completed', endedAt: isoOf(p.completed_at) ?? at, ...(typeof p.duration_ms === 'number' ? { durationMs: p.duration_ms } : {}), transition: { to: aborted ? 'interrupted' : 'ended' }, turnId: tid, source: source() });
        if (st.turnId === tid) st.turnId = undefined;
      } else if (p.type === 'error' || p.type === 'stream_error') {
        out.push({ ...base, id: `${ctx.sessionKey}:turn:error@${hash(`${at}:${offset ?? ''}`)}`, phase: 'transition', category: 'turn', operation: 'turn', status: 'failed', at, transition: { to: 'error' }, error: clean(p.message ?? 'error', ERROR_CAP), ...(st.turnId ? { turnId: st.turnId } : {}), source: source() });
      } else if (p.type === 'item_completed') {
        out.push(...codexItem(p.item, ctx, st, { at: isoOf(p.started_at_ms) ?? at, endedAt: isoOf(p.completed_at_ms) ?? at, turnId: turnId ?? st.turnId, ...(offset !== undefined ? { offset } : {}) }));
      }
      return out;
    }
    case 'response_item': {
      const callId = okId(p.call_id);
      if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        const name = String(p.namespace ? `${p.namespace}.${p.name}` : p.name ?? (p.type === 'local_shell_call' ? 'local_shell' : 'tool')).slice(0, 80);
        let args: any = p.arguments ?? p.input;
        if (typeof args === 'string' && args.trimStart().startsWith('{')) {
          try {
            args = JSON.parse(args);
          } catch {
            // keep the text
          }
        }
        if (!callId) return out;
        const cwd = st.cwd ?? ctx.cwd;
        if (CODEX_COMMAND.has(name) || p.type === 'local_shell_call') {
          const command = p.type === 'local_shell_call' ? p.action?.command : (args?.command ?? args?.cmd);
          const target = commandTarget(command, args?.workdir ?? p.action?.working_directory ?? cwd, ctx.roots);
          const id = `${ctx.sessionKey}:${callId}`;
          st.remember(callId, { ids: [id], category: 'command', operation: name, at, ...(offset !== undefined ? { offset } : {}), target, ...(st.turnId ? { turnId: st.turnId } : {}) });
          out.push({ ...base, id, phase: 'call', category: 'command', operation: name, status: 'requested', at, target, callId, ...(st.turnId ? { turnId: st.turnId } : {}), source: source() });
        } else if (name === 'apply_patch') {
          const patch = typeof args === 'string' ? args : typeof args?.input === 'string' ? args.input : typeof args?.patch === 'string' ? args.patch : '';
          const files = patchFiles(patch);
          const ids: string[] = [];
          files.forEach((f, i) => {
            const target = fileTarget(f.kind === 'move' && f.moveTo ? f.moveTo : f.path, cwd, ctx.roots);
            const id = fileEventId(ctx.sessionKey, callId, target, i);
            ids.push(id);
            out.push({ ...base, id, phase: 'call', category: 'edit', operation: 'apply_patch', status: 'requested', change: { proposed: true, applied: 'pending', kind: f.kind }, at, target, callId, ...(st.turnId ? { turnId: st.turnId } : {}), source: source() });
          });
          st.remember(callId, { ids, category: 'edit', operation: 'apply_patch', at, ...(offset !== undefined ? { offset } : {}), ...(st.turnId ? { turnId: st.turnId } : {}) });
        } else if (name === 'view_image' && typeof args?.path === 'string') {
          const id = `${ctx.sessionKey}:${callId}`;
          const target = fileTarget(args.path, cwd, ctx.roots);
          st.remember(callId, { ids: [id], category: 'read', operation: name, at, ...(offset !== undefined ? { offset } : {}), target });
          out.push({ ...base, id, phase: 'call', category: 'read', operation: name, status: 'requested', at, target, callId, source: source() });
        } else if (name === 'exec') {
          // a code-mode script: the commands it runs arrive as their own CommandExecution items
          const id = `${ctx.sessionKey}:${callId}`;
          st.remember(callId, { ids: [id], category: 'tool', operation: 'exec', at, ...(offset !== undefined ? { offset } : {}), ...(st.turnId ? { turnId: st.turnId } : {}) });
          out.push({ ...base, id, phase: 'call', category: 'tool', operation: 'exec', status: 'requested', at, target: { kind: 'none', command: 'code-mode script' }, callId, ...(st.turnId ? { turnId: st.turnId } : {}), source: source() });
        } else st.remember(callId, { ids: [`${ctx.sessionKey}:${callId}`], category: 'quiet', operation: name, at, ...(offset !== undefined ? { offset } : {}) });
        return out;
      }
      if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') && callId) {
        const info = st.calls.get(callId);
        if (!info || info.category === 'quiet' || info.category === 'search' || info.category === 'session' || info.category === 'turn') return out;
        info.done = true;
        const r = codexExit(p.output);
        let status: ActivityStatus;
        let change: ActivityEvent['change'] | undefined;
        if (info.category === 'command') status = r.exitCode === undefined ? 'completed' : r.exitCode === 0 ? 'succeeded' : 'failed';
        else if (info.category === 'edit') {
          const failed = (r.exitCode !== undefined && r.exitCode !== 0) || /^(error|failed|invalid)|failed to apply|patch rejected/im.test(r.text);
          const ok = /\bSuccess\b/.test(r.text) && !failed;
          status = ok ? 'succeeded' : failed ? 'failed' : 'unknown';
          change = { proposed: true, applied: ok ? 'confirmed' : failed ? 'failed' : 'unknown' };
        } else if (info.category === 'read') status = /error|not found|no such file/i.test(r.text.slice(0, 200)) ? 'failed' : 'succeeded';
        else status = 'completed';
        for (const id of info.ids) out.push({ ...base, id, phase: 'result', category: info.category, operation: info.operation, status, endedAt: at, ...(change ? { change } : {}), ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}), ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}), ...(status === 'failed' ? { error: clean(r.text.replace(/^\s*(Exit code|Wall time):.*$/gm, '').replace(/^\s*Output:\s*$/m, ''), ERROR_CAP) } : {}), callId, source: source() });
      }
      return out;
    }
    default:
      return out;
  }
}

/**
 * Codex's daemon notifications on a connection Agentic OS already holds (turns it runs): the same items the rollout
 * records, plus `item/started`, which the rollout never keeps. Ids are the item ids, so they merge with the rollout's.
 */
export function parseCodexDaemon(method: string, params: any, ctx: ParseContext, st: SessionState): Observation[] {
  if (!params || typeof params !== 'object') return [];
  const turnId = okId(params.turnId ?? params.turn?.id);
  if (method === 'item/started' || method === 'item/completed') return codexItem(params.item, ctx, st, { at: ctx.now, endedAt: ctx.now, ...(turnId ? { turnId } : {}), started: method === 'item/started' });
  if ((method === 'turn/started' || method === 'turn/completed') && turnId) {
    const base = { provider: ctx.provider, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey };
    const done = method === 'turn/completed';
    const status = params.turn?.status === 'interrupted' ? 'interrupted' : params.turn?.status === 'failed' ? 'failed' : done ? 'completed' : 'running';
    if (!done) st.turnId = turnId;
    return [{ ...base, id: `${ctx.sessionKey}:turn:${turnId}`, phase: done ? 'result' : 'transition', category: 'turn', operation: 'turn', status, ...(done ? { endedAt: ctx.now } : { at: ctx.now }), transition: { to: done ? (status === 'interrupted' ? 'interrupted' : 'ended') : 'started' }, turnId, source: { kind: 'daemon' } }];
  }
  return [];
}

// ---------------------------------------------------------------- managed runtimes (upgrade plan 3.3, 2026-11-11)

/** ACP's tool kinds (agentclientprotocol.com) as Live Activity's categories. think, fetch, switch_mode and other are not
 * file or command work, and are not recorded (Claude's other tools are not either). */
const ACP_CATEGORY: Record<string, ActivityCategory> = { read: 'read', search: 'search', edit: 'edit', delete: 'edit', move: 'edit', execute: 'command' };
const ACP_CHANGE: Record<string, 'update' | 'delete' | 'move'> = { edit: 'update', delete: 'delete', move: 'move' };
/** Local · Strata's file tools (agents/managed/local-tools.ts), which Agentic OS runs itself. Its other tools (the vault's,
 * an Orchestrator's) are Agentic OS's own and not recorded, as Claude's MCP tools are not. */
const STRATA_CATEGORY: Record<string, ActivityCategory> = { read_file: 'read', list_files: 'search', search_files: 'search', write_file: 'edit', edit_file: 'edit', run_command: 'command', fetch_page: 'tool' };
/** Cursor's tools by the name its tool_call carries ({ readToolCall } is "read"; agents/managed/cursor.ts). */
const CURSOR_SEARCH = new Set(['glob', 'grep', 'ls', 'semSearch']);
const CURSOR_CHANGE = /edit|write|delete|replace|diff/i, CURSOR_SHELL = /shell|terminal|bash|powershell|command/i;
/** agy's reading tool as its steps name it (view_file, measured on 1.5.0); its change tools are the adapter's own reading
 * (antigravity.ts: write, replace, sed_file, notebook_edit). Every other tool is shown by its name. */
const AGY_READ = /^(view_file|read_file)$/;

const pathList = (v: unknown, n = 32): string[] => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && !!p).slice(0, n) : []);

/** A managed turn's call id: the item its adapter named, kept to its turn (a local model's call ids repeat from turn to
 * turn, and agy numbers its steps again in each turn), as one safe token. */
function managedCallId(turn: string | undefined, item: string): string {
  const t = (turn ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'turn';
  const raw = `${t}.${item}`;
  return CALL_ID_RE.test(raw) ? raw : `${t}.${hash(item, 16)}`;
}

/**
 * One tool event of a runtime that writes no transcript Agentic OS reads, as its adapter sends it to the conversation
 * (agents/managed/contract.ts RuntimeSink.event; activity/service.ts observeLive) → observations. What each runtime's
 * event carries is all that is used (shared/activity.ts activityReach says it for each, in its own words):
 *  - Grok, OpenCode and Local · Hermes (ACP): the kind the runtime gives the call, the bounded paths the call names,
 *    and whether it completed or failed, in ACP's own words for its status. OpenCode deliberately contributes neither its
 *    ACP title nor any non-path input here.
 *  - Local · Strata (local.ts): the tool calls Agentic OS ran itself, with the path each named and whether it worked.
 *  - Cursor (cursor.ts): its tool by name, the path its arguments named and what its result said, when its tool call
 *    carried them.
 *  - Gemini (antigravity.ts): which tool a step ran, and when it was done. agy names no file and no outcome there in any
 *    shape that was measured, so neither is shown: a read or an edit names no file, and its outcome is not recorded.
 * A call is "running" until its runtime reports it done; an edit is applied only on that runtime's own completed result.
 * When its turn ends (a 'turn-end' record from the managed service, review of package 3.3) every call of that turn the
 * runtime never reported done is closed, as Claude's and Codex's records close theirs: interrupted when the turn was
 * stopped or cancelled, otherwise its outcome unknown; an edit's change then is not known to be applied. And a call Agentic
 * OS itself refused (its refusal, or the person's Deny through it: the event carries refused) is declined, never applied,
 * whatever the runtime later reports for it: the app's own answer is the stronger evidence.
 */
export function parseManaged(runtime: string, ev: any, ctx: ParseContext, st: SessionState, turn?: string): Observation[] {
  if (ev && typeof ev === 'object' && ev.kind === 'turn-end') return closeManagedTurn(ev.state, ctx, st, turn);
  if (!ev || typeof ev !== 'object' || (ev.kind !== 'tool' && ev.kind !== 'change')) return [];
  const d = ev.detail && typeof ev.detail === 'object' ? ev.detail : {};
  const item = typeof ev.itemId === 'string' && ev.itemId ? ev.itemId.slice(0, 120) : undefined;
  if (!item) return [];
  const tool = typeof d.tool === 'string' ? d.tool.slice(0, 160) : '';
  const done = d.phase === 'completed' || d.phase === 'failed';
  let category: ActivityCategory | undefined, paths: string[] = [], command: string | undefined, pattern: string | undefined, error: string | undefined, exitCode: number | undefined, host: string | undefined;
  let changeKind: 'update' | 'delete' | 'move' | undefined, outcome: 'ok' | 'failed' | 'declined' | undefined;
  if (runtime === 'grok' || runtime === 'opencode' || runtime === 'local-hermes') {
    const kind = String(d.toolKind ?? '');
    category = ACP_CATEGORY[kind];
    paths = pathList(d.paths);
    // OpenCode contributes only its sanitized operation label; Grok and Hermes use the ACP title they report.
    if (category === 'command') command = tool;
    changeKind = ACP_CHANGE[kind];
    // Agentic OS answered this call's permission request with a refusal: declined, whatever the runtime reports after it
    outcome = done && d.refused === true ? 'declined' : d.phase === 'completed' ? 'ok' : d.phase === 'failed' ? 'failed' : undefined;
  } else if (runtime === 'local-strata') {
    // a tool of one of its MCP servers (2026-11-11, local-mcp.ts): shown by server and tool, never its arguments or result
    const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
    category = STRATA_CATEGORY[tool] ?? (mcp ? 'tool' : undefined);
    if (mcp) host = `MCP ${mcp[1]}: ${mcp[2]}`;
    const input = d.input && typeof d.input === 'object' ? d.input : {};
    const named = typeof d.path === 'string' && d.path ? d.path : typeof input.path === 'string' && input.path ? input.path : undefined;
    paths = named ? [named] : [];
    if (tool === 'search_files' && typeof input.pattern === 'string') pattern = input.pattern;
    if (tool === 'edit_file') changeKind = 'update';
    // its command tool (2026-11-11): the command and its exit code; one the owner declined or that was not run is declined
    // (its result names no command: the one its call named is kept)
    if (tool === 'run_command') command = typeof input.command === 'string' ? input.command : st.calls.get(managedCallId(turn, item))?.target?.command;
    if (tool === 'run_command' && typeof d.exitCode === 'number' && Number.isInteger(d.exitCode)) exitCode = d.exitCode;
    // fetch_page (2026-11-11): the host only, never the address or what came back
    if (tool === 'fetch_page') host = typeof d.host === 'string' ? d.host : typeof input.host === 'string' ? input.host : undefined;
    if (d.phase === 'completed') outcome = d.notRun === true && (tool === 'run_command' || !!mcp) ? 'declined' : d.ok === true ? 'ok' : 'failed';
    if (outcome === 'failed' && typeof d.output === 'string' && tool !== 'fetch_page' && !mcp) error = clean(d.output, ERROR_CAP);
  } else if (runtime === 'cursor') {
    category = tool === 'read' ? 'read' : CURSOR_SEARCH.has(tool) ? 'search' : CURSOR_CHANGE.test(tool) ? 'edit' : CURSOR_SHELL.test(tool) ? 'command' : undefined;
    paths = pathList(d.paths);
    if (category === 'command' && typeof d.command === 'string') command = d.command;
    if (category === 'edit' && /delete/i.test(tool)) changeKind = 'delete';
    outcome = d.outcome === 'success' ? 'ok' : d.outcome === 'error' ? 'failed' : d.outcome === 'rejected' ? 'declined' : undefined;
  } else if (runtime === 'antigravity') {
    category = ev.kind === 'change' ? 'edit' : AGY_READ.test(tool) ? 'read' : 'tool';
  }
  if (!category) return [];
  const status: ActivityStatus = !done ? 'running' : outcome === 'ok' ? (category === 'tool' ? 'completed' : 'succeeded') : outcome ?? 'completed';
  const applied = !done ? 'pending' : outcome === 'ok' ? 'confirmed' : outcome === 'failed' ? 'failed' : outcome === 'declined' ? 'declined' : 'unknown';
  const callId = managedCallId(turn, item);
  // the call as first reported, then its outcome; an outcome whose call was never seen is the whole of what is known
  const phase: Observation['phase'] = !done ? 'call' : st.calls.has(callId) ? 'result' : 'full';
  const base = { provider: ctx.provider, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey };
  const operation = clean(host ? (host.startsWith('MCP ') ? host : `${tool} ${host}`) : tool || category, 80);
  const unnamed: ActivityTarget = { kind: category === 'search' ? 'directory' : 'file', unresolved: 'a file it did not name' };
  // one event per file the call names, the same file named twice (an ACP call's location and its input's relative path) once
  const seen = new Set<string>();
  const targets: ActivityTarget[] = (category === 'command' ? [commandTarget(command ?? tool, ctx.cwd, ctx.roots)]
    : category === 'tool' ? [{ kind: 'none' as const }]
    : category === 'search' ? [searchTarget(paths[0], pattern, ctx.cwd, ctx.roots)]
    : paths.length ? paths.map((p) => fileTarget(p, ctx.cwd, ctx.roots)) : [unnamed]).filter((t) => { if (!t.path) return true; const k = pathKey(t.path); if (seen.has(k)) return false; seen.add(k); return true; });
  const out: Observation[] = targets.map((target, i) => ({
    ...base, id: i === 0 ? `${ctx.sessionKey}:${callId}` : fileEventId(ctx.sessionKey, callId, target, i), phase, category: category!, operation, status,
    ...(category === 'edit' ? { change: { proposed: true, applied, ...(changeKind ? { kind: changeKind } : {}) } } : {}),
    ...(done ? { endedAt: ctx.now } : { at: ctx.now }), target, ...(exitCode !== undefined ? { exitCode } : {}), ...(error ? { error } : {}), callId, ...(turn ? { turnId: turn } : {}), basis: 'observed' as const, source: { kind: ctx.source },
  }));
  if (!done) st.remember(callId, { ids: out.map((o) => o.id), category: category!, operation, at: ctx.now, target: targets[0], ...(turn ? { turnId: turn } : {}) });
  else { const call = st.calls.get(callId); if (call) call.done = true; }
  return out;
}

/** The end of a managed turn (parseManaged): each call of that turn still open is closed, interrupted when the turn was
 * stopped (its result state 'interrupted'), otherwise with its outcome unknown. Nothing else is said about it. */
function closeManagedTurn(state: unknown, ctx: ParseContext, st: SessionState, turn: string | undefined): Observation[] {
  if (!turn) return [];
  const status: ActivityStatus = state === 'interrupted' ? 'interrupted' : 'unknown';
  const base = { provider: ctx.provider, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey };
  const out: Observation[] = [];
  for (const [callId, info] of st.calls) {
    if (info.done || info.turnId !== turn || info.category === 'quiet') continue;
    info.done = true;
    for (const id of info.ids) out.push({ ...base, id, phase: 'result', category: info.category, operation: info.operation, status, ...(info.category === 'edit' ? { change: { proposed: true, applied: 'unknown' as const } } : {}), endedAt: ctx.now, callId, turnId: turn, basis: 'observed', source: { kind: ctx.source } });
  }
  return out;
}
