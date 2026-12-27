import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentSummary, AgentTurn } from '../../shared/types.js';
import { sha256Text } from '../lib/hash.js';
import { coded } from '../lib/http.js';
import { childEnv, spawnArgs, type ResolvedBinary } from '../providers/common.js';
import { ownedProcess } from './managed/owned-process.js';
import { runtimeJobs } from './managed/runtime-job.js';
import { spawnRuntime } from './managed/runtime-starter.js';
import { NATIVE_ID_RE } from './native-worktree.js';
import { redactSecrets } from './redact.js';
import { readLines } from './transcripts.js';

// The overlapping disposable turns finished within seven seconds. Keep four times that much quiet
// before sending. This is an activity check, not an exclusive provider lock.
export const NATIVE_QUIET_MS = 30_000;
export const NATIVE_BUSY = 'This conversation is working or was just updated. Try again when it is idle.';
export interface NativeCliDestination {
  route: NonNullable<AgentSummary['nativeResume']>['route'];
  file: string;
}

const MAX_PROOF_BYTES = 1024 * 1024;
const CLI_TIMEOUT_MS = 120_000;
const normalizeNewlines = (text: string) => text.replace(/\r\n/g, '\n');

function grokUser(line: string): { text: string; index?: number } | undefined {
  try {
    const entry = JSON.parse(line);
    if (entry?.type !== 'user' || entry.synthetic_reason) return;
    const content = Array.isArray(entry.content)
      ? entry.content.filter((part: { type?: string; text?: string }) => part?.type === 'text').map((part: { text: string }) => part.text).join('')
      : entry.content;
    if (typeof content !== 'string') return;
    const value: unknown = entry.prompt_index;
    const index = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    return { text: normalizeNewlines(content), index };
  } catch { return; }
}

function grokHistoryAnchor(file: string, size: number): { index: number; hash: string } | { offset: number; hash: string } | undefined {
  const tail = readLines(file, Math.max(0, size - MAX_PROOF_BYTES), size);
  const last = tail.lines.at(-1);
  for (const line of tail.lines.reverse()) {
    const prompt = grokUser(line.text);
    if (prompt?.index !== undefined) return { index: prompt.index, hash: sha256Text(prompt.text) };
  }
  return last && tail.end === size ? { offset: last.offset, hash: sha256Text(last.text) } : undefined;
}

function grokInputRecorded(file: string, offset: number, text: string, anchor: ReturnType<typeof grokHistoryAnchor>): boolean {
  if (!fs.lstatSync(file).isFile() || fs.realpathSync.native(file) !== file) return false;
  const size = fs.statSync(file).size;
  const expected = normalizeNewlines(text);
  if (!anchor || 'offset' in anchor) {
    if (!anchor && offset !== 0) return false;
    if (anchor) {
      const last = readLines(file, anchor.offset, offset).lines[0];
      if (!last || sha256Text(last.text) !== anchor.hash) return false;
    }
    return readLines(file, offset, Math.min(size, offset + MAX_PROOF_BYTES)).lines.some(line => grokUser(line.text)?.text === expected);
  }
  // A TUI resume can rewrite the file. Prove continuity with the previous indexed user prompt, then
  // require the next index with the exact approved text. An older occurrence of the text cannot count.
  let previousFound = false;
  return readLines(file, Math.max(0, size - MAX_PROOF_BYTES), size).lines.some(line => {
    const prompt = grokUser(line.text);
    if (prompt?.index === undefined) return false;
    if (prompt.index === anchor.index && sha256Text(prompt.text) === anchor.hash) previousFound = true;
    return previousFound && prompt.index === anchor.index + 1 && prompt.text === expected;
  });
}

const AGY_METADATA = /^The current local time is: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\.\n<\/ADDITIONAL_METADATA>(?![\s\S])/;

function antigravityInputRecorded(file: string, before: fs.Stats, text: string): boolean {
  const current = fs.lstatSync(file);
  if (!sameTranscript(current, before) || fs.realpathSync.native(file) !== file) return false;
  const prefix = `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n`;
  return readLines(file, before.size, Math.min(current.size, before.size + MAX_PROOF_BYTES)).lines.some(line => {
    try {
      const entry = JSON.parse(line.text);
      return entry?.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT' && entry.status === 'DONE' &&
        typeof entry.content === 'string' && entry.content.startsWith(prefix) && AGY_METADATA.test(entry.content.slice(prefix.length));
    } catch { return false; }
  });
}

function sameTranscript(a: fs.Stats, b: fs.Stats): boolean {
  return a.isFile() && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

/** Send one prompt to the exact native ID. No output from a successful reply is retained. */
export function startNativeCli(bin: ResolvedBinary, destination: NativeCliDestination, id: string, cwd: string, text: string,
  finish: (code: number | null, receipt: NonNullable<AgentTurn['transport']>) => void, turnId: string, turnDir: string) {
  const grok = destination.route === 'grok-cli-resume';
  const label = grok ? 'Grok CLI' : 'Antigravity CLI';
  if (bin.needsShell || !path.isAbsolute(bin.path)) throw coded(`${label} needs a supported executable that can start without a shell.`, 'UNSUPPORTED');
  if (!NATIVE_ID_RE.test(id)) throw coded('The native conversation ID is invalid.', 'CONFLICT');
  const file = fs.realpathSync.native(destination.file), before = fs.lstatSync(destination.file);
  if (!before.isFile() || file !== destination.file) throw coded('The native transcript changed. Review a new card.', 'CONFLICT');
  if (Date.now() - before.mtimeMs < NATIVE_QUIET_MS) throw coded(NATIVE_BUSY, 'CONFLICT');
  const grokAnchor = grok ? grokHistoryAnchor(file, before.size) : undefined;
  const promptFile = grok ? path.join(turnDir, `${turnId}.prompt.txt`) : undefined;
  const args = promptFile ? ['--resume', id, '--permission-mode', 'plan', '--verbatim', '--prompt-file', promptFile]
    : [`--conversation=${id}`, '--sandbox', '--settings={"toolPermission":"strict"}', '--disable-slash-commands', '--input-format=stream-json', '--output-format=stream-json', '--print-timeout=110s'];
  const sp = spawnArgs(bin, args);
  if (promptFile) {
    fs.mkdirSync(turnDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(promptFile, text, { flag: 'wx', mode: 0o600 });
  }
  const clearPrompt = () => { if (promptFile) try { fs.rmSync(promptFile, { force: true }); } catch { /* the app's data directory stays private */ } };
  let child;
  try { child = spawnRuntime(grok ? 'grok' : 'antigravity', sp, { cwd, env: childEnv() }, { key: turnId, executable: sp.file }); }
  catch (error) { clearPrompt(); throw error; }
  const owned = ownedProcess(child, undefined, turnId, { jobs: runtimeJobs, key: turnId, executable: sp.file });
  const stop = () => owned.end();
  void owned.own().catch(() => undefined);
  let submitted = grok, result: string | undefined, problem = '', stderr = '', timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void stop().catch(() => undefined); }, CLI_TIMEOUT_MS);
  child.stdin.on('error', () => undefined);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
  child.once('error', error => { problem = error.message; });

  if (grok) {
    child.stdout.resume();
    child.stdin.end();
  } else createInterface({ input: child.stdout }).on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== 'object' || problem) return;
    if (event.conversation_id !== undefined && event.conversation_id !== id) {
      problem = 'Antigravity opened a different conversation ID.';
      if (!submitted) child.stdin.end();
    } else if (event.event === 'init' && !submitted) {
      if (event.conversation_id !== id || typeof event.init?.cwd !== 'string' || path.relative(cwd, event.init.cwd) || event.init.permission_mode !== 'strict') {
        problem = 'Antigravity did not confirm the conversation, its folder and strict headless permissions.';
      } else try {
        const current = fs.lstatSync(file);
        if (!sameTranscript(current, before) || current.mtimeMs !== before.mtimeMs || current.size !== before.size) problem = NATIVE_BUSY;
      } catch { problem = 'The native transcript changed. Review a new card.'; }
      if (problem) child.stdin.end();
      else {
        submitted = true;
        child.stdin.end(JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
      }
    } else if (event.event === 'result' && submitted && result === undefined) {
      // agy can omit the ID on result. The init above has already bound this process to the exact conversation.
      result = typeof event.result?.status === 'string' ? event.result.status : '';
      if (result !== 'SUCCESS' && typeof event.result?.error === 'string') problem = event.result.error;
    }
  });

  const onExit = (code: number | null) => {
    clearTimeout(timer);
    clearPrompt();
    const visible = (message: string) => redactSecrets(message.replaceAll(text, '[reviewed message]')).slice(0, 800);
    if (timedOut) return finish(code, { outcome: 'unknown', detail: `${label} timed out. Check the original conversation before trying again.` });
    if (code !== 0 || problem || !submitted || (result !== undefined && result !== 'SUCCESS')) {
      const errors = grok ? stderr.trim() : stderr.split(/\r?\n/).filter(line => !/^\s*warning\b/i.test(line)).join('\n').trim();
      return finish(code, { outcome: 'refused', detail: visible(problem || errors) || `${label} did not confirm a successful turn (exit ${code ?? 'unknown'}).` });
    }
    if (!grok && result !== 'SUCCESS') return finish(code, { outcome: 'unknown', detail: 'Antigravity exited without confirming the turn result. Check the original conversation before trying again.' });
    try {
      if (grok ? grokInputRecorded(file, before.size, text, grokAnchor) : antigravityInputRecorded(file, before, text)) {
        const warning = grok ? '' : visible(stderr.split(/\r?\n/).filter(line => /^\s*warning\b/i.test(line)).join(' ').trim());
        const detail = 'Delivered. The original conversation records the approved message.'
          + (grok ? ' If Grok is open, reopen the conversation before continuing in that terminal.' : '');
        return finish(code, { outcome: 'acknowledged', detail: warning ? `${detail} Antigravity CLI reported ${warning}` : detail });
      }
    } catch { /* a successful exit is insufficient if the exact input cannot be read back */ }
    finish(code, { outcome: 'unknown', detail: grok
      ? 'Grok CLI exited successfully, but the original conversation does not yet confirm the exact message. Check it before trying again.'
      : 'Antigravity reported success, but Lattice Aspect could not verify the exact message in a new transcript record. Check the original conversation before trying again.' });
  };
  child.once('close', code => {
    const reportExit = () => onExit(code);
    void owned.exited.then(reportExit, reportExit);
  });
  return { pid: child.pid, stop };
}
