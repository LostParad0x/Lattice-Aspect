import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Stand-in Claude and Codex records for Live Activity, in the shapes read from this machine's own stores on 2026-10-07
 * (Claude Code 2.1.289 transcripts with toolUseResult; Codex 0.161 rollouts with event_msg/item_completed). Only
 * structure is copied; every value is made up.
 */

let n = 0;
const uuid = () => `${(++n).toString(16).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
export const iso = (t: number) => new Date(t).toISOString();

export const claude = {
  prompt: (text: string, at: number, cwd: string) => ({ type: 'user', uuid: uuid(), timestamp: iso(at), cwd, entrypoint: 'cli', message: { role: 'user', content: text } }),
  call: (id: string, name: string, input: Record<string, unknown>, at: number, cwd: string, extra: Record<string, unknown> = {}) => ({ type: 'assistant', uuid: uuid(), timestamp: iso(at), cwd, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }] }, ...extra }),
  result: (id: string, content: string, at: number, cwd: string, opts: { isError?: boolean; tur?: unknown; sidechain?: boolean } = {}) => ({
    type: 'user',
    uuid: uuid(),
    timestamp: iso(at),
    cwd,
    ...(opts.sidechain ? { isSidechain: true } : {}),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(opts.isError ? { is_error: true } : {}) }] },
    ...(opts.tur !== undefined ? { toolUseResult: opts.tur } : {}),
  }),
  stopHooks: (at: number) => ({ type: 'system', subtype: 'stop_hook_summary', uuid: uuid(), timestamp: iso(at) }),
  title: (t: string) => ({ type: 'custom-title', customTitle: t }),
};

export const codex = {
  meta: (id: string, cwd: string, at: number) => ({ timestamp: iso(at), type: 'session_meta', payload: { id, cwd, originator: 'codex_cli_rs', thread_source: 'user' } }),
  context: (cwd: string, at: number) => ({ timestamp: iso(at), type: 'turn_context', payload: { cwd, model: 'gpt-6-astra', sandbox_policy: { type: 'workspace-write' }, approval_policy: 'never' } }),
  started: (turnId: string, at: number) => ({ timestamp: iso(at), type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, started_at: Math.floor(at / 1000) } }),
  complete: (turnId: string, at: number) => ({ timestamp: iso(at), type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, duration_ms: 1200 } }),
  command: (itemId: string, command: string, cwd: string, exit: number, at: number, opts: { thread?: string; turn?: string; parsed?: unknown[]; status?: string } = {}) => ({
    timestamp: iso(at + 50),
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: opts.thread ?? 't', turn_id: opts.turn ?? 'turn-1', started_at_ms: at, completed_at_ms: at + 50, item: { type: 'CommandExecution', id: itemId, command, cwd, exit_code: exit, status: opts.status ?? (exit === 0 ? 'completed' : 'failed'), parsed_cmd: opts.parsed ?? [{ type: 'unknown', cmd: command }], aggregated_output: exit === 0 ? 'ok\n' : 'error: it broke\n', stdout: '', stderr: exit === 0 ? '' : 'error: it broke', duration: { secs: 0, nanos: 50_000_000 } } },
  }),
  fileChange: (itemId: string, changes: Record<string, { type: string; unified_diff?: string; content?: string }>, status: string, at: number, opts: { turn?: string } = {}) => ({
    timestamp: iso(at + 20),
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: 't', turn_id: opts.turn ?? 'turn-1', started_at_ms: at, completed_at_ms: at + 20, item: { type: 'FileChange', id: itemId, changes: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { move_path: null, ...v }])), status, stdout: '', stderr: status === 'failed' ? 'patch did not apply' : '' } },
  }),
  applyPatch: (callId: string, patch: string, at: number) => ({ timestamp: iso(at), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: callId, input: patch } }),
  shell: (callId: string, command: string, workdir: string, at: number) => ({ timestamp: iso(at), type: 'response_item', payload: { type: 'function_call', name: 'shell_command', call_id: callId, arguments: JSON.stringify({ command, workdir }) } }),
  output: (callId: string, text: string, at: number, custom = false) => ({ timestamp: iso(at), type: 'response_item', payload: { type: custom ? 'custom_tool_call_output' : 'function_call_output', call_id: callId, output: text } }),
};

export function writeJsonl(file: string, recs: unknown[], append = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = recs.map((r) => JSON.stringify(r)).join('\n') + (recs.length ? '\n' : '');
  if (append) fs.appendFileSync(file, text);
  else fs.writeFileSync(file, text);
}

export function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repository with a couple of committed files, and (optionally) a linked worktree of it with the same files. */
export function makeRepo(root: string, files: Record<string, string>, worktree?: string): void {
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  if (worktree) git(root, 'worktree', 'add', '-q', worktree, '-b', 'side');
}
