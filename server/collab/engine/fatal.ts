/**
 * What the Shared projects engine does with an error nothing handled (Write after close, 2026-11-22;
 * docs/collab/progress/2D.md). An unhandled rejection or an uncaught exception leaves the engine in a state nobody knows,
 * so it does not carry on: it writes one bounded line, tells the service with a `collab-error` event (code
 * `engine-fault`) if the channel is still up, and exits with its own code (COLLAB_ENGINE_EXIT.fault), which the
 * supervisor restarts within its usual limit.
 *
 * What is said about the error is built from an allow-list (package 2D's second fix pass, item 5), never filtered out of
 * its text: an error's message, and any name or code a caller chose, can hold a key in any spelling (hex with colons, a
 * Buffer's printed bytes, a run of base64), and no pattern recognises them all. So the line holds only the error's class
 * (an identifier from the code that made it), a code from the fixed list below when the error carries one, and the
 * function and file names of its top frames; never its message. The binding's own log lines use the same description.
 *
 * This file imports nothing at run time, so the supervisor tests' stand-in engine (a plain .mjs) loads the same code.
 */

export type FaultKind = 'unhandled-rejection' | 'uncaught-exception';

/** The event as the host sends it (one in shared/collab/ipc.ts' collabEventSchema). */
export interface FaultEvent { kind: 'event'; event: 'collab-error'; code: 'engine-fault'; message: string; projectId: null }

export interface FaultPolicy {
  /** Hands the event to the IPC channel; resolves once the OS has it, rejects when the channel is closed. */
  send(event: FaultEvent): Promise<void>;
  /** Writes the line (the engine's stderr, which the supervisor keeps the last lines of). */
  write(line: string): void;
  /** Ends the process. */
  exit(code: number): void;
  /** The exit code (COLLAB_ENGINE_EXIT.fault). */
  code: number;
  /** How long the event may take before the process exits anyway (1 s). */
  waitMs?: number;
}

interface ProcessLike {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (reason: unknown) => void): unknown;
  off(event: 'unhandledRejection' | 'uncaughtException', listener: (reason: unknown) => void): unknown;
  exitCode?: number | string | null | undefined;
}

/**
 * The codes this package's errors carry, written out here because this file imports nothing: the binding's refusal codes
 * (shared/collab/ipc.ts), the peer node's (net/errors.ts), the store's (store/paths.ts) and the few file-system codes a
 * removal or a write meets. A code not in this list is left out of the line, whatever it says.
 */
export const FAULT_CODES: ReadonlySet<string> = new Set([
  // binding (COLLAB_BINDING_CODES and COLLAB_BINDING_CODES_2)
  'no-identity', 'identity-mismatch', 'not-found', 'exists', 'wrong-role', 'not-open', 'too-many', 'no-route', 'wrong-mode',
  'invitation-malformed', 'invitation-unsupported', 'invitation-code-mismatch', 'invitation-expired', 'not-joined', 'access-removed',
  'invalid-command', 'limit', 'read-only', 'network', 'rendezvous', 'relay', 'failed', 'has-members', 'confirm-required',
  'key-reused', 'in-doubt', 'devices-stranded',
  // peer node (NetErrorCode)
  'denied', 'mode-off', 'not-connected', 'peer-closed', 'queue-full', 'frame-too-large', 'deadline', 'connection-lost',
  'version-incompatible', 'hello-timeout', 'stopped', 'listen-failed', 'remote-error', 'dial-failed', 'invalid-address',
  'invalid-frame', 'frame-timeout', 'aborted',
  // store (CollabStoreErrorCode)
  'bad-id', 'bad-root', 'unknown-store', 'too-large', 'outbox-full', 'inbox-full', 'lease-lost', 'unknown-item', 'oversize',
  'quota', 'disk-space', 'disk-full', 'length-mismatch', 'hash-mismatch', 'chunk-length', 'chunk-corrupt', 'bad-index',
  'unknown-transfer', 'transfer-state', 'too-many-transfers', 'not-committed', 'bad-manifest', 'too-many-standbys',
  'bad-value', 'store-failed', 'hash-budget', 'write-timeout',
  // the file system, as a removal or a write meets it
  'EBUSY', 'EPERM', 'EACCES', 'ENOENT', 'ENOTEMPTY', 'ENOSPC', 'EMFILE', 'EEXIST',
]);

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
/** An identifier the code wrote (a class's name): ASCII letters, digits and underscore, starting with a letter. */
const IDENT = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** A name someone set on a plain Error is believed only in this narrow shape: letters only, ending in "Error". */
const ERROR_NAME = /^[A-Z][A-Za-z]{0,26}Error$/;
const FUNCTION_NAME = /^[A-Za-z_$][A-Za-z0-9_$.<>]{0,47}$/;
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,47}\.(?:ts|mts|cts|js|mjs|cjs)$/;
const FRAME = /^\s*at (?:async )?(?:new )?(?:([^\s()[\]]+)(?: \[as [^\]]*\])? \()?([^()]+?)\)?\s*$/;
const FRAMES_KEPT = 3;

/** The error's class, from its constructor (the code's own), else a narrow Error name, else what kind of value it is. */
function classOf(error: unknown): string {
  if (error === null) return 'null';
  if (typeof error !== 'object' && typeof error !== 'function') return typeof error;
  let ctor = '';
  try { ctor = (Object.getPrototypeOf(error) as { constructor?: { name?: unknown } } | null)?.constructor?.name as string ?? ''; } catch { ctor = ''; }
  if (typeof ctor === 'string' && IDENT.test(ctor) && ctor !== 'Error' && ctor !== 'Object') return ctor;
  let name: unknown;
  try { name = (error as { name?: unknown }).name; } catch { name = undefined; }
  if (typeof name === 'string' && ERROR_NAME.test(name)) return name;
  return typeof ctor === 'string' && IDENT.test(ctor) ? ctor : 'object';
}

/** The error's code, only when it is one of this package's (FAULT_CODES). */
function codeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  let code: unknown;
  try { code = (error as { code?: unknown }).code; } catch { return null; }
  return typeof code === 'string' && FAULT_CODES.has(code) ? code : null;
}

/**
 * The top frames' function and file names. The lines the message takes at the head of the stack are skipped first, so a
 * message written to look like a frame is never read as one; a frame whose names are not plain identifiers is dropped.
 */
function framesOf(error: unknown): string[] {
  if (!error || typeof error !== 'object') return [];
  let stack: unknown, message: unknown;
  try { stack = (error as { stack?: unknown }).stack; message = (error as { message?: unknown }).message; } catch { return []; }
  if (typeof stack !== 'string') return [];
  const lines = stack.split('\n');
  const head = typeof message === 'string' && message.length > 0 ? message.split('\n').length : 1;
  const out: string[] = [];
  for (const line of lines.slice(head)) {
    if (out.length >= FRAMES_KEPT) break;
    const m = FRAME.exec(line);
    if (!m) continue;
    const file = (m[2] ?? '').replace(/:\d+(?::\d+)?$/, '').split(/[\\/]/).pop() ?? '';
    if (!FILE_NAME.test(file)) continue;
    const fn = m[1] && FUNCTION_NAME.test(m[1]) ? m[1] : null;
    out.push(fn ? `${fn} (${file})` : file);
  }
  return out;
}

/** An error as the engine may say it anywhere: its class, its code from the fixed list, and its top frames. Never its message. */
export function describeError(error: unknown): string {
  let cls = 'unknown', code: string | null = null, frames: string[] = [];
  try { cls = classOf(error); } catch { cls = 'unknown'; }
  try { code = codeOf(error); } catch { code = null; }
  try { frames = framesOf(error); } catch { frames = []; }
  return clip(`${cls}${code ? `, ${code}` : ''}${frames.length ? ` at ${frames.join(', ')}` : ''}`, 220);
}

/** The line and the event's message for a fault: the kind, then what describeError allows, each bounded. */
export function describeFault(kind: FaultKind, error: unknown): { line: string; message: string } {
  let cls = 'unknown', code: string | null = null;
  try { cls = classOf(error); code = codeOf(error); } catch { /* the class alone, or nothing */ }
  return {
    line: clip(`[collab-engine] fatal ${kind}: ${describeError(error)}`, 260),
    message: clip(`The engine met an error nothing handled (${kind}, ${cls}${code ? `, ${code}` : ''}) and ended itself so that a clean one is started.`, 300),
  };
}

/** Installs the handlers on the process; the first fault ends it, and any after that while it ends are ignored. Returns the uninstall. */
export function installFaultHandlers(proc: ProcessLike, policy: FaultPolicy): () => void {
  let ending = false;
  const fault = (kind: FaultKind) => (reason: unknown) => {
    if (ending) return;
    ending = true;
    // the code is set first, so the process ends with it however it ends from here
    proc.exitCode = policy.code;
    let said: { line: string; message: string };
    try { said = describeFault(kind, reason); } catch { said = { line: `[collab-engine] fatal ${kind}`, message: `The engine met an error nothing handled (${kind}) and ended itself so that a clean one is started.` }; }
    try { policy.write(said.line); } catch { /* nowhere to write it */ }
    let done = false;
    const end = () => { if (done) return; done = true; policy.exit(policy.code); };
    const timer = setTimeout(end, Math.max(0, policy.waitMs ?? 1000));
    let sent: Promise<void>;
    try { sent = policy.send({ kind: 'event', event: 'collab-error', code: 'engine-fault', message: said.message, projectId: null }); } catch (error) { sent = Promise.reject(error); }
    sent.then(() => undefined, () => undefined).then(() => { clearTimeout(timer); end(); });
  };
  const onRejection = fault('unhandled-rejection'), onException = fault('uncaught-exception');
  proc.on('unhandledRejection', onRejection);
  proc.on('uncaughtException', onException);
  return () => { proc.off('unhandledRejection', onRejection); proc.off('uncaughtException', onException); };
}
