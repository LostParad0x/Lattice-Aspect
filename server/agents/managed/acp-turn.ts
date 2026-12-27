import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RuntimeSink, RuntimeSpec } from './contract.js';
import type { JsonRpcProcess } from './json-rpc.js';
import { canonicalInRoots, localManagedPath, managedRoot, nameProtected, searchReaches, settingsFolderRefused, supportedManagedPath, vaultPlace, vaultSpellings, type ProtectedPlace } from './path-policy.js';
import { isInside, looksLikeSecretPath } from '../../lib/paths.js';
import type { Approvals } from '../../../shared/access.js';
import type { TurnSignal } from '../../../shared/limits.js';
import { rpcSignal, withSignal } from './limit-signals.js';
import { PLATFORM_KEYS } from './runtime-environment.js';
import { TURN_TOOLS_IDLE_ENV, TURN_TOOLS_URL_ENV } from './tools-bridge.js';
import { boundText, boundValue, REQUEST_PART_BUDGET, REQUEST_PART_CHANGES, REQUEST_PART_TEXT } from './record-text.js';
import type { RequestParts } from '../../../shared/unified.js';
import { parsePatchText } from '../../../shared/patch-text.js';

/**
 * The Agent Client Protocol (https://agentclientprotocol.com) as Agentic OS speaks it to a runtime it owns, one process per
 * turn (2026-11-04, the Grok CLI's `grok agent stdio`). JSON-RPC 2.0 lines over stdio; this side is the client. It never
 * offers file-system or terminal capabilities, so the runtime uses its own tools, and every permission request the runtime
 * makes is refused here (what the configuration does not allow, and anything in the vault or a protected folder), answered
 * with a one-time yes here (Within scope and Trusted, acpAnswer) or put in front of the person (Requests panel).
 * Requests carry string ids ("aos-N") so the shared transport (json-rpc.ts) hands their answers to this side unread.
 */
export const ACP_PROTOCOL = 1;

export interface AcpToolCall { toolCallId?: unknown; name?: unknown; title?: unknown; kind?: unknown; status?: unknown; rawInput?: unknown; locations?: unknown; content?: unknown }
export interface AcpPermissionOption { optionId?: unknown; name?: unknown; kind?: unknown }
export interface AcpUpdate { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } | unknown; toolCallId?: unknown; title?: unknown; kind?: unknown; status?: unknown; rawInput?: unknown; rawOutput?: unknown; locations?: unknown; entries?: unknown; used?: unknown; size?: unknown; cost?: unknown }

/** How much of a tool call an ACP runtime's event keeps (2026-12-01, the turn's rows for every runtime): each input string to
 * 400 characters as Local · Strata keeps its inputs, the output to 2,000 as Strata keeps its own, and the diffs' texts to
 * 6,000 in all, so the event stays well inside the 16,000 characters the service keeps whole (service.ts event). */
export const ACP_INPUT = 400, ACP_OUTPUT = 2000, ACP_DIFFS = 6000;
export interface AcpCallRecord { rawInput?: Record<string, unknown>; output?: string; outputCut?: true; exitCode?: number; diffs?: Array<{ path: string; old?: string; new?: string; cut?: true }> }
/**
 * What one tool_call or tool_call_update says about the call beyond its title, kind and paths, as the event keeps it: its
 * rawInput (bounded), its output (the text blocks of its content, else its rawOutput: a string, or an object's output,
 * stdout or content string), an exit code its rawOutput names, and the diffs its content carries (ACP's { type: 'diff',
 * path, oldText, newText }). Read from the protocol's shapes; which of them Grok and Hermes send is not yet measured.
 */
export function acpCallRecord(u: Pick<AcpUpdate, 'rawInput' | 'rawOutput' | 'content'>): AcpCallRecord {
  const out: AcpCallRecord = {};
  if (u.rawInput && typeof u.rawInput === 'object' && !Array.isArray(u.rawInput)) { const b = boundValue(u.rawInput, ACP_INPUT, 16, 2) as Record<string, unknown>; if (Object.keys(b).length) out.rawInput = b; }
  const blocks = Array.isArray(u.content) ? u.content.slice(0, 32).filter((c): c is Record<string, unknown> => !!c && typeof c === 'object') : [];
  const texts = blocks.map((c) => (c.type === 'content' && c.content && typeof c.content === 'object' ? c.content as Record<string, unknown> : c)).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text as string);
  const raw = u.rawOutput, rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  const rawText = typeof raw === 'string' ? raw : rawObj ? [rawObj.output, rawObj.stdout, rawObj.content, rawObj.text].find((v): v is string => typeof v === 'string') : undefined;
  const text = texts.length ? texts.join('\n') : rawText;
  if (text && text.trim()) { const b = boundText(text, ACP_OUTPUT); out.output = b.text; if (b.cut) out.outputCut = true; }
  const exit = rawObj ? [rawObj.exitCode, rawObj.exit_code].find((v): v is number => typeof v === 'number' && Number.isInteger(v)) : undefined;
  if (exit !== undefined) out.exitCode = exit;
  let room = ACP_DIFFS;
  for (const c of blocks.filter((b) => b.type === 'diff' && typeof b.path === 'string').slice(0, 8)) {
    const d: NonNullable<AcpCallRecord['diffs']>[number] = { path: String(c.path).slice(0, 1024) };
    for (const [key, from] of [['old', c.oldText], ['new', c.newText]] as const) {
      if (typeof from !== 'string') continue;
      const b = boundText(from, Math.max(0, room)); room -= Math.min(from.length, Math.max(0, room));
      d[key] = b.text; if (b.cut) d.cut = true;
    }
    (out.diffs ??= []).push(d);
  }
  return out;
}
/**
 * The files an edit's output names when its call names none in its locations or input (2026-12-01, Hermes 0.23.1's patch:
 * "✅ patch completed for `file`\nFiles: `C:\\…\\src\\app.js`, `C:\\…\\README.md`"): the backquoted paths on its "Files:"
 * line, at most 32. None when there is no such line.
 */
export function outputFiles(output: string | undefined): string[] {
  const line = output?.split(/\r?\n/).find((l) => /^\s*Files?:\s*`/.test(l));
  if (!line) return [];
  return [...line.matchAll(/`([^`\r\n]{1,1024})`/g)].map((m) => m[1]!).filter((p) => /[\\/]/.test(p) || /\.\w{1,8}$/.test(p)).slice(0, 32);
}

/**
 * An ACP runtime's permission request in its parts (shared/unified.ts RequestParts; 2026-12-01, after Grok's and Hermes'
 * cards showed only the app's note where Claude's show the command or the change): from the tool call the request carries,
 * as Claude's are from its tool's input (claude.ts claudeRequestParts). A command: its rawInput's command (else the command
 * in backquotes in its title, "Execute `node src/app.js`"), the call's own description as about. A file change: the file
 * (the first the call names), its change as old and new text when the call's diff content or its input (old_string and
 * new_string, Grok's search_replace) holds it, else the content a write writes; the other files it names as a note. Bounded
 * as Claude's (REQUEST_PART_TEXT, REQUEST_PART_BUDGET), cut when anything was left out. note: the app's own line about the
 * request (the detail's words), kept as the parts' last note. Display only: the detail, the decisions and the payload are
 * built as before. Undefined for any other kind of call, or a change that names no file.
 */
export function acpRequestParts(tool: AcpToolCall, kind: string, note?: string): RequestParts | undefined {
  const input = tool.rawInput && typeof tool.rawInput === 'object' && !Array.isArray(tool.rawInput) ? tool.rawInput as Record<string, unknown> : {};
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const title = text(tool.title);
  const notes = note ? [note] : [];
  if (kind === 'execute') {
    const command = text(input.command) ?? text(input.cmd) ?? (title ? /`([^`]+)`/.exec(title)?.[1] : undefined);
    if (!command) return undefined;
    const about = text(input.description);
    return { ...(about ? { about: about.slice(0, 400) } : {}), command: command.slice(0, REQUEST_PART_TEXT), ...(notes.length ? { notes } : {}) };
  }
  if (!WRITE_KINDS.has(kind)) return undefined;
  const blocks = Array.isArray(tool.content) ? tool.content.slice(0, 32).filter((c): c is Record<string, unknown> => !!c && typeof c === 'object') : [];
  const diffs = blocks.filter((b) => b.type === 'diff' && typeof b.path === 'string');
  // patch text as the change (2026-12-01, a real Hermes approval: one diff block whose path is "a, b" and whose new text is
  // "*** Begin Patch / *** Update File: a / …"): the patch whole, which the card draws file by file (shared/patch-text.ts)
  const patchText = [...diffs.map((d) => d.newText), input.patch, input.input].find((v): v is string => typeof v === 'string' && !!parsePatchText(v));
  if (patchText) {
    const files = parsePatchText(patchText)!;
    const room = Math.min(REQUEST_PART_BUDGET, REQUEST_PART_TEXT * 2), cut = patchText.length > room;
    return { file: files[0]!.path, content: cut ? patchText.slice(0, room).replace(/[^\n]*$/, '') : patchText, ...(notes.length ? { notes } : {}), ...(cut ? { cut: true as const } : {}) };
  }
  const files = [...new Set([...diffs.map((d) => String(d.path)), ...acpRequestPaths(kind, tool.locations, tool.rawInput, '.').paths, ...(title ? titleFiles(title) : [])])].filter(Boolean);
  const file = files[0];
  if (!file) return undefined;
  let room = REQUEST_PART_BUDGET, cut = false;
  const keep = (v: unknown): string => { const s = typeof v === 'string' ? v : '', n = Math.max(0, Math.min(s.length, REQUEST_PART_TEXT, room)); if (n < s.length) cut = true; room -= n; return s.slice(0, n); };
  const out: RequestParts = { file };
  const own = diffs.filter((d) => samePath(String(d.path), file));
  if (own.length) {
    const changes = own.filter((d) => typeof d.oldText === 'string');
    if (changes.length) out.changes = changes.slice(0, REQUEST_PART_CHANGES).map((d) => ({ old: keep(d.oldText), new: keep(d.newText) }));
    else if (typeof own[0]!.newText === 'string') out.content = keep(own[0]!.newText);
  } else if (typeof input.old_string === 'string' && typeof input.new_string === 'string') out.changes = [{ old: keep(input.old_string), new: keep(input.new_string), ...(input.replace_all === true ? { all: true as const } : {}) }];
  else if (typeof input.content === 'string') out.content = keep(input.content);
  const others = files.slice(1);
  if (others.length) notes.unshift(`Also changes ${others.slice(0, 8).join(', ')}${others.length > 8 ? ` and ${others.length - 8} more` : ''}.`);
  if (!out.changes && out.content === undefined) notes.unshift(others.length ? 'Its request names the files but not the change.' : 'Its request names the file but not the change.');
  return { ...out, ...(notes.length ? { notes } : {}), ...(cut ? { cut: true as const } : {}) };
}
/** The paths a request's title names after a colon or in backquotes ("Approve edit: C:\\a.js, C:\\b.md", "Edit `C:\\a.js`"). */
function titleFiles(title: string): string[] {
  const quoted = [...title.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
  // a list after the title's own colon and a space ("Approve edit: a, b"), never a drive's colon ("C:\…")
  const listed = quoted.length ? [] : /^[^`]*?[^A-Za-z]?\w+:\s+(.+)$/.exec(title)?.[1]?.split(/,\s+/).map((p) => p.trim()) ?? [];
  return [...quoted, ...listed].filter((p) => /^([A-Za-z]:[\\/]|[\\/]|\.{1,2}[\\/])/.test(p) && p.length <= 1024);
}
const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
export type AcpStop = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

/** Requests sent to the runtime, answered through onMessage (string ids are never matched by json-rpc.ts). hide: what the
 * adapter keeps out of a refusal's words (withoutSecrets with acpSecretValues: the secret values of every server the turn
 * hands, the tool bridge's included), applied before those words are cut or kept (review of 2026-11-23). */
export class AcpClient {
  private next = 1;
  private firstPromptReply?: string;
  private firstRefusal?: { error: Error; code: number };
  /** ACP v1 -32000 means the operation requires authentication before it can run. Only the matching
   * first frame can prove this. A tool request, an update or an ambiguous reply leaves execution uncertain. */
  isInitialAuthRefusal(error: Error): boolean { return this.firstRefusal?.error === error && this.firstRefusal.code === -32000; }
  /** A protocol error identifies a failed prompt. It cannot establish non-delivery or process exit. */
  isInitialInternalError(error: Error): boolean { return this.firstRefusal?.error === error && this.firstRefusal.code === -32603; }
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout; onReply?: () => void }>();
  onRequest?: (id: unknown, method: string, params: any) => void;
  onNotification?: (method: string, params: any) => void;
  constructor(readonly rpc: JsonRpcProcess, private readonly hide: (text: string) => string = (text) => text) {
    rpc.onMessage = (m: any) => this.message(m);
    const prior = rpc.onClose;
    rpc.onClose = (error) => { this.firstPromptReply = undefined; this.firstRefusal = undefined; for (const p of this.pending.values()) { if (p.timer) clearTimeout(p.timer); p.reject(error); } this.pending.clear(); prior?.(error); };
  }
  request(method: string, params: unknown, timeoutMs?: number, beforeWrite?: () => void, onReply?: () => void): Promise<any> {
    const id = `aos-${this.next++}`;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`${method}: no answer in time.`), { code: 'UNAVAILABLE' })); }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer, onReply });
      const writing = method === 'session/prompt' ? () => {
        beforeWrite?.();
        this.firstRefusal = undefined;
        this.firstPromptReply = id;
      } : beforeWrite;
      this.rpc.write({ jsonrpc: '2.0', id, method, params }, writing).catch((error: Error) => { if (timer) clearTimeout(timer); this.pending.delete(id); reject(error); });
    });
  }
  notify(method: string, params: unknown): Promise<void> { return this.rpc.write({ jsonrpc: '2.0', method, params }); }
  respond(id: unknown, result: unknown): Promise<void> { return this.rpc.write({ jsonrpc: '2.0', id, result }); }
  refuse(id: unknown, code: number, message: string): Promise<void> { return this.rpc.write({ jsonrpc: '2.0', id, error: { code, message } }); }
  private message(m: any): void {
    const prompt = this.firstPromptReply;
    this.firstPromptReply = undefined;
    this.firstRefusal = undefined;
    if (!m || typeof m !== 'object') return;
    if (typeof m.method === 'string') {
      if ('id' in m && m.id !== null && m.id !== undefined) this.onRequest?.(m.id, m.method, m.params);
      else this.onNotification?.(m.method, m.params);
      return;
    }
    if (typeof m.id !== 'string' || !this.pending.has(m.id)) return;
    const p = this.pending.get(m.id)!; this.pending.delete(m.id); if (p.timer) clearTimeout(p.timer);
    // The next frame in this stream chunk can arrive before the awaiting caller resumes.
    p.onReply?.();
    // the refusal's own code and words go with it (limit-signals.ts): a limit is recognised from them when the turn ends
    if (m.error) {
      const refusal = this.refusal(m.error);
      if (m.id === prompt && m.jsonrpc === '2.0' && !('method' in m) && !('result' in m)
          && (m.error.code === -32000 || m.error.code === -32603) && typeof m.error.message === 'string') {
        this.firstRefusal = { error: refusal, code: m.error.code };
      }
      p.reject(refusal);
    } else p.resolve(m.result);
  }
  /** A refusal as this side keeps it: its words (and its data's) with every value hide() covers replaced first, then cut (200
   * characters for the error, the signal's own bound for its words), so no part of a value is left by a cut (review of
   * 2026-11-23: until then the words were cut first and the adapter hid what was left, which kept up to five characters of a
   * value cut short). A code that holds a value is left out by hiddenSignal, where the turn ends. */
  private refusal(error: any): Error {
    const raw = typeof error === 'object' ? error : { message: error }, hide = (v: unknown) => (typeof v === 'string' ? this.hide(v) : v);
    const shown = { ...raw, message: hide(raw.message), ...(raw.data && typeof raw.data === 'object' ? { data: { ...raw.data, message: hide(raw.data.message) } } : {}) };
    const words = typeof error === 'object' ? String(shown.message ?? '') : '';
    return withSignal(Object.assign(new Error(`The runtime refused the request (${Number(error.code) || 'error'}): ${words.slice(0, 200)}`), { code: 'PROVIDER_REFUSED' }), rpcSignal(shown));
  }
}

/** An MCP server as an ACP session takes it (stdio: name, command, args, env as name/value pairs). */
export interface AcpMcpServer { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
/** The MCP servers a session is given: the tool bridge when the turn has one (turn-tools.ts), otherwise none. */
export function acpMcpServers(spec: Pick<RuntimeSpec, 'toolBridge'>): AcpMcpServer[] {
  const bridge = spec.toolBridge;
  return bridge ? [{ name: bridge.name, command: bridge.command, args: [...bridge.args], env: Object.entries(bridge.env).map(([name, value]) => ({ name, value })) }] : [];
}
/** A remote MCP server as an ACP session takes it, when the agent declared that transport (ACP: http, sse). */
export interface AcpRemoteMcpServer { type: 'http' | 'sse'; name: string; url: string; headers: Array<{ name: string; value: string }> }
/** The transports beside stdio the runtime declared in its initialize answer (ACP: agentCapabilities.mcpCapabilities); stdio
 * every ACP agent takes. Only a literal true counts. */
export const acpMcpTransports = (init: unknown): { http: boolean; sse: boolean } => {
  const c = (init as { agentCapabilities?: { mcpCapabilities?: { http?: unknown; sse?: unknown } } } | null | undefined)?.agentCapabilities?.mcpCapabilities;
  return { http: c?.http === true, sse: c?.sse === true };
};
/**
 * The owner's MCP servers a Local · Hermes turn is handed (the owner, 2026-11-11; spec.mcpServers, read by the
 * service from his Claude, Codex or Gemini configuration), after the tool bridge, in ACP's shapes: a stdio server always, an
 * http or sse one only when the runtime declared that transport in its answer (acpMcpTransports). One it did not declare is
 * left out and named in leftOut, for the conversation. A name the bridge holds is never taken by one of the owner's.
 */
export function acpHandedMcpServers(spec: Pick<RuntimeSpec, 'toolBridge' | 'mcpServers'>, init: unknown): { servers: Array<AcpMcpServer | AcpRemoteMcpServer>; owner: string[]; leftOut: Array<{ name: string; transport: 'http' | 'sse' }> } {
  const declared = acpMcpTransports(init), pairs = (o: Record<string, string> | undefined) => Object.entries(o ?? {}).map(([name, value]) => ({ name, value }));
  const servers: Array<AcpMcpServer | AcpRemoteMcpServer> = [...acpMcpServers(spec)], owner: string[] = [], leftOut: Array<{ name: string; transport: 'http' | 'sse' }> = [];
  for (const [name, d] of Object.entries(spec.mcpServers ?? {})) {
    if (servers.some((s) => s.name === name)) continue;
    if (d.type === 'stdio') servers.push({ name, command: d.command, args: [...(d.args ?? [])], env: pairs(d.env) });
    else if (declared[d.type]) servers.push({ type: d.type, name, url: d.url, headers: pairs(d.headers) });
    else { leftOut.push({ name, transport: d.type }); continue; }
    owner.push(name);
  }
  return { servers, owner, leftOut };
}
/** Known command words are useful in a diagnostic. An unrecognised positional value may be a credential. */
const publicMcpArgs = new Set(['github', 'server', 'serve', 'stdio', 'streamable-http', 'http', 'sse', 'start', 'run']);
function argValues(arg: string, index: number, args: readonly string[], command: string, serverName: string): string[] {
  const previous = args[index - 1] ?? '';
  if (/^--?[\w.-]*(?:key|token|auth|password|passwd|secret|credential|header|cookie|signature)s?$/i.test(previous)) return [arg];
  const flag = /^--?[A-Za-z0-9_.-]+=(.*)$/s.exec(arg);
  if (flag) return [flag[1]!];
  if (arg.startsWith('-')) return [];
  if (/^https?:\/\//i.test(arg)) return [arg, ...urlValues(arg)];
  const script = index === 0 && /(?:^|[\\/])(?:node|python[\d.]*|bun|deno)(?:\.exe)?$/i.test(command) && /^[\w.-]+\.(?:[cm]?js|py)$/i.test(arg);
  if (script || !previous.startsWith('-') && (arg === serverName || publicMcpArgs.has(arg))) return [];
  return [arg];
}
/** Keep the credentials, query values, fragment and unrecognised path segments private, as written and decoded. */
function urlValues(url: string, serverName?: string): string[] {
  let u: URL; try { u = new URL(url); } catch { return [url]; }
  const decode = (v: string) => { try { return decodeURIComponent(v.replace(/\+/g, ' ')); } catch { return v; } };
  // A server's configured name is already public. Its appearance as a path component alone is no reason to
  // erase it from the catalog. The same value in a password, header, fragment or query stays private.
  const segments = u.pathname.split('/');
  const pathValues = segments.filter((v, i) => {
    if (/^(?:hooks?|webhooks?|tokens?|keys?|s)$/i.test(decode(segments[i - 1] ?? ''))) return true;
    const word = decode(v);
    return word !== serverName && !publicMcpArgs.has(word);
  });
  const raw = [u.username, u.password, u.hash.slice(1), ...pathValues, ...u.search.slice(1).split('&').flatMap((p) => { const i = p.indexOf('='); return i < 0 ? [p] : [p.slice(i + 1)]; })];
  return raw.flatMap((v) => [v, decode(v)]);
}
/** Names in the tool bridge's environment that hold no secret (service.ts toolBridge): the platform variables, the two
 * options contextBridgeEnvironment adds (the ones it blanks are empty), the service's local address and a test's idle wait. */
const BRIDGE_PUBLIC: ReadonlySet<string> = new Set([...PLATFORM_KEYS, 'TSX_TSCONFIG_PATH', 'ELECTRON_RUN_AS_NODE', TURN_TOOLS_URL_ENV, TURN_TOOLS_IDLE_ENV]);
/** The tool bridge's values that may be secrets (review of 2026-11-23): every value of its environment but those names, so its
 * own secret (AGENTIC_OS_TURN_TOOLS_TOKEN, turn-tools.ts: the session's for Local · Hermes, the turn's for Grok) and any name
 * added later. Its command and arguments are this build's own Node and paths. */
export const bridgeSecretValues = (bridge: RuntimeSpec['toolBridge']): string[] => Object.entries(bridge?.env ?? {}).filter(([name, value]) => value && !BRIDGE_PUBLIC.has(name.toUpperCase())).map(([, value]) => value);
/** The values in the handed servers' definitions that may be secrets, to keep out of anything Agentic OS writes or shows (a
 * refusal the runtime words with them in it): the tool bridge's (bridgeSecretValues; until 2026-11-23 it was left out,
 * though it is handed first), and of the owner's servers the environment and header values, the values in a stdio server's
 * arguments (review of 2026-11-11: an --api-key=… or a key given after its flag) and the parts of a remote server's URL that
 * can carry one. Each also as JSON writes it (a refusal may quote the list as JSON). Only values long enough to be told apart
 * from ordinary words; longest first, so a value inside a longer one is never half replaced. */
export const acpSecretValues = (spec: Pick<RuntimeSpec, 'mcpServers' | 'toolBridge'>): string[] => {
  const values = [...bridgeSecretValues(spec.toolBridge), ...Object.entries(spec.mcpServers ?? {}).flatMap(([name, d]) => d.type === 'stdio' ? [...Object.values(d.env ?? {}), ...(d.args ?? []).flatMap((arg, i, args) => argValues(arg, i, args, d.command, name))] : [...Object.values(d.headers ?? {}), ...urlValues(d.url, name)])];
  return [...new Set(values.flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]).filter((v) => v.length >= 6))].sort((a, b) => b.length - a.length);
};
/** Hermes's own limits on the MCP servers one session is handed (its gateway's validate_servers, session_local_mcp.py): at
 * most 16, and the list at most 65,536 characters as it writes it (compact JSON, each character beyond ASCII as \uXXXX). */
export const HERMES_MCP_MAX = 16, HERMES_MCP_MAX_CHARS = 65_536;
/** The length of a server list as Hermes measures it, from what Agentic OS sends (Hermes may count its own copy of it a
 * little differently). */
export const acpMcpListChars = (servers: readonly unknown[]): number => { const j = JSON.stringify(servers); let n = j.length; for (let i = 0; i < j.length; i++) if (j.charCodeAt(i) > 0x7f) n += 5; return n; };
/** Text with every one of those values replaced, and the start of one (six characters or more) where the text ends, for text
 * cut before it reached here (AcpClient hides a refusal's words before it cuts them). */
export function withoutSecrets(text: string, secrets: readonly string[]): string {
  let out = secrets.reduce((t, s) => t.split(s).join('[hidden]'), text);
  for (const s of secrets) for (let k = s.length - 1; k >= 6; k--) if (out.endsWith(s.slice(0, k))) { out = `${out.slice(0, out.length - k)}[hidden]`; break; }
  return out;
}
/** A refusal's signal with the handed servers' values hidden (review of 2026-11-11): its words as the turn's error is, and
 * any one-word field that holds one of them left out. Local · Hermes and, since 2026-11-23, Grok. */
export function hiddenSignal(signal: TurnSignal | undefined, hide: (text: string) => string): TurnSignal | undefined {
  if (!signal) return undefined;
  const out: TurnSignal = { ...signal };
  if (out.words) out.words = hide(out.words);
  for (const key of ['code', 'terminalReason', 'reachedType'] as const) if (out[key] !== undefined && hide(out[key]!) !== out[key]) delete out[key];
  return out;
}

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : undefined);

/** What one ACP message may hold of attached images: the transport's bound for a message (json-rpc.ts, 2 MB) less room for
 * the text and the frame. */
export const ACP_IMAGE_BUDGET = 1_800_000;
/** Whether the runtime declared image input in its initialize answer (ACP: agentCapabilities.promptCapabilities.image). */
export const acpTakesImages = (init: unknown): boolean => (init as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } } | null | undefined)?.agentCapabilities?.promptCapabilities?.image === true;
/**
 * The prompt of an ACP turn (upgrade plan 3.3, 2026-11-11): its text, then the images attached to the message as ACP image
 * content, only when the runtime declared image input (acpTakesImages) and as many as fit the message's bound beside the
 * text. Its own declaration decides, nothing else: an image it did not declare, or one that does not fit, reaches it as the
 * path in the attachments block only (the text always names every attached file), and note says so for the conversation.
 */
export function acpPrompt(text: string, images: RuntimeSpec['attachmentImages'], init: unknown, label: string): { prompt: Array<Record<string, unknown>>; sent: number; note?: string } {
  const prompt: Array<Record<string, unknown>> = [{ type: 'text', text }];
  const all = images ?? [];
  if (!all.length) return { prompt, sent: 0 };
  const plural = all.length === 1 ? 'image' : 'images';
  if (!acpTakesImages(init)) return { prompt, sent: 0, note: `${label} did not declare image input in its ACP answer, so the attached ${plural} reached it as ${all.length === 1 ? 'a path' : 'paths'} in the attachments block only.` };
  // the text as the message carries it (escaped), so a long text and full images together never pass the bound
  let budget = ACP_IMAGE_BUDGET - Buffer.byteLength(JSON.stringify(text), 'utf8');
  const left: string[] = [];
  let sent = 0;
  for (const image of all) {
    let data: string | undefined;
    try { data = fs.readFileSync(image.path).toString('base64'); } catch { data = undefined; }
    if (!data || data.length + 200 > budget) { left.push(path.basename(image.path)); continue; }
    budget -= data.length + 200;
    prompt.push({ type: 'image', mimeType: image.type, data });
    sent++;
  }
  return { prompt, sent, ...(left.length ? { note: `${left.length === all.length ? `The attached ${plural}` : `${left.length} of the attached images (${left.join(', ').slice(0, 300)})`} did not fit in one message to ${label} (about ${Math.round(ACP_IMAGE_BUDGET / 1_000_000 * 10) / 10} MB in all), so ${left.length === 1 ? 'it' : 'they'} reached it as ${left.length === 1 ? 'a path' : 'paths'} in the attachments block only.` } : {}) };
}
/** An option the person's answer maps to; never an "always" option (that would persist a grant in the runtime's own config). */
export function pickOption(options: AcpPermissionOption[], want: 'allow' | 'reject'): string | undefined {
  const kinds = want === 'allow' ? ['allow_once'] : ['reject_once', 'reject_always'];
  for (const kind of kinds) { const o = options.find(x => x.kind === kind && typeof x.optionId === 'string'); if (o) return o.optionId as string; }
  return undefined;
}

/**
 * The tool of this turn's tool bridge a permission request is for, when the request itself says so (review of package 3.3,
 * 2026-11-11): its kind is "other" (or none), and its title is exactly the bridge's server name and one of the tools the
 * bridge serves this turn, in a form MCP clients name such a tool by (mcp__agentic_os_tools__report,
 * agentic_os_tools__report, mcp_agentic_os_tools_report, agentic_os_tools.report, agentic_os_tools/report,
 * agentic_os_tools:report, or "report (agentic_os_tools MCP Server)"). Such a call needs no answer from the role's filter:
 * the bridge decides every call itself, for this agent and against its scope, as Claude's and Codex's own channels do.
 * undefined: the request does not identify one (a bare tool name, a title with more in it, another kind), and it is decided
 * as any other request.
 */
/**
 * The folders an ACP runtime's requests are answered in as in its own folder (2026-11-20; its folder alone until then):
 * its writable approved locations while it has its editing role's tools (write), for changes and reads; its read-only ones
 * (and writable ones while it cannot edit) and the attachment folders of this send, for reads and searches only.
 */
export function acpScope(spec: Pick<RuntimeSpec, 'cwd' | 'config' | 'attachmentRoots'>, write: boolean): { roots: string[]; readRoots: string[] } {
  const locations = spec.config.locations ?? [];
  return {
    roots: [spec.cwd, ...locations.filter(l => l.write && write).map(l => l.path)],
    readRoots: [...locations.filter(l => !l.write || !write).map(l => l.path), ...(spec.attachmentRoots ?? [])],
  };
}
export function bridgeToolOf(tool: AcpToolCall, spec: Pick<RuntimeSpec, 'toolBridge' | 'hostTools'>): string | undefined {
  const server = spec.toolBridge?.name, names = spec.hostTools?.specs.map((t) => t.name) ?? [];
  if (!server || !names.length) return undefined;
  if (tool.kind !== undefined && tool.kind !== null && tool.kind !== 'other') return undefined;
  const title = typeof tool.title === 'string' ? tool.title.trim() : '';
  if (!title || title.length > 200) return undefined;
  for (const name of names) {
    const forms = [`mcp__${server}__${name}`, `${server}__${name}`, `mcp_${server}_${name}`, `${server}.${name}`, `${server}/${name}`, `${server}:${name}`, `${name} (${server} MCP Server)`];
    if (forms.includes(title)) return name;
  }
  return undefined;
}

/** Edits, deletions and moves write; a fetch reaches the network. Unknown kinds are treated as needing the person. */
export const WRITE_KINDS = new Set(['edit', 'delete', 'move']);
/** What a reviewer below Trusted may be asked to approve: reading and searching only (a command could write, unconfined on
 * Windows). A Trusted reviewer is answered as its Edit role is (2026-11-12): grok.ts and hermes.ts apply this only below. */
export const REVIEW_KINDS = new Set(['read', 'search', 'think']);
/** Kinds that work on the files they name: reading and searching them, and the runtime's edits, deletions and moves. */
export const FILE_KINDS = new Set(['read', 'search', ...WRITE_KINDS]);

/** Fields of a tool call's input that name a file or folder it works on (a move's destination may be named only there). */
const PATH_KEYS = new Set(['path', 'paths', 'file', 'files', 'filename', 'file_path', 'file_paths', 'filePath', 'filePaths', 'filepath', 'source', 'sources', 'src', 'from', 'source_path', 'sourcePath', 'old_path', 'oldPath', 'destination', 'dest', 'dst', 'to', 'target', 'target_path', 'targetPath', 'destination_path', 'destinationPath', 'new_path', 'newPath', 'directory', 'dir', 'cwd']);

/**
 * Every path a tool call names (review of 2026-11-10): its ACP `locations` ([{ path, line? }]) and the path fields of its
 * input, since `locations` is only a follow-along hint and a move's destination may appear in the input alone. complete is
 * false when that list cannot be trusted to be whole: a location without a path, more than 32 of them, a path field that is
 * not a string, nothing named at all, or a move that names fewer than two different paths (then where it goes is unknown).
 */
export function acpRequestPaths(kind: string, locations: unknown, rawInput: unknown, base: string): { paths: string[]; complete: boolean } {
  const paths: string[] = [];
  let complete = true;
  const take = (v: unknown) => { if (typeof v === 'string' && v) paths.push(v); else complete = false; };
  if (Array.isArray(locations)) { if (locations.length > 32) complete = false; for (const l of locations.slice(0, 32)) take(l && typeof l === 'object' ? (l as { path?: unknown }).path : undefined); }
  else if (locations !== undefined && locations !== null) complete = false;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    for (const [key, value] of Object.entries(rawInput as Record<string, unknown>)) {
      if (!PATH_KEYS.has(key) || value === undefined || value === null) continue;
      if (Array.isArray(value)) { if (value.length > 32) complete = false; value.slice(0, 32).forEach(take); } else take(value);
    }
  }
  if (!paths.length) complete = false;
  if (kind === 'move' && new Set(paths.map(p => path.resolve(base, p).replace(/[\\/]+$/, '').toLowerCase())).size < 2) complete = false;
  return { paths, complete };
}

/** Where a named path falls. closed: why, when it is refused for a reason of its own (by name, as a settings folder a
 * confined agent is kept out of, as a hard link, or for the protected folders it holds, named). */
type Place = { place: 'open' | 'closed' | 'held'; at: string; real?: string; holds?: ProtectedPlace[]; refused?: 'name' | 'settings' | 'link' };
/**
 * Where one named path falls, by its spelling and by its real path (links and junctions followed, a missing tail allowed):
 * 'closed', inside one of the closed folders, or a folder that holds protected ones (`holds`: for a change, deleting or
 * moving it takes them along; for a read or a search, a search of it goes through them, reviews of 2026-11-10), or, for a
 * request that works on files, what Claude's own file tools refuse as well (third review, item 4; `named`): a name that
 * looks like it holds credentials or a credential store of the home folder ('name'), a settings folder such as .git or
 * .claude for a confined agent ('settings'), and a file with more than one hard link; 'held', somewhere this check cannot
 * place (a UNC, drive-relative or 8.3 spelling, trailing dots or spaces, a link it cannot follow), or a credential-like
 * name in a request of another kind; otherwise 'open'.
 */
function placeOf(raw: string, base: string, closed: readonly string[], holds: (p: string) => ProtectedPlace[], files: (p: string) => boolean, named: (p: string) => 'name' | 'settings' | undefined): Place {
  if (/^[\\/]{2}|^[a-z]:(?![\\/])/i.test(raw)) return { place: 'held', at: raw };
  const at = path.resolve(base, raw);
  const inside = (p: string) => closed.some(root => isInside(root, p));
  if (inside(at)) return { place: 'closed', at };
  const heldAt = holds(at);
  if (heldAt.length) return { place: 'closed', at, holds: heldAt };
  const namedAt = named(at);
  if (namedAt) return { place: 'closed', at, refused: namedAt };
  if (!supportedManagedPath(at)) return { place: 'held', at };
  const real = localManagedPath(at, true);
  if (!real) return { place: 'held', at };
  if (inside(real)) return { place: 'closed', at, real };
  const heldReal = holds(real);
  if (heldReal.length) return { place: 'closed', at, real, holds: heldReal };
  const namedReal = named(real);
  if (namedReal) return { place: 'closed', at, real, refused: namedReal };
  // a hard link cannot be told from the file it shares, wherever that is: Claude's tools refuse it, and so does this
  if (files(real)) { try { const st = fs.lstatSync(real); if (st.isFile() && st.nlink > 1) return { place: 'closed', at, real, refused: 'link' }; } catch { /* not there yet */ } }
  // a request of another kind that names a credential-like path still goes to the person, as before
  return { place: looksLikeSecretPath(at) || looksLikeSecretPath(real) ? 'held' : 'open', at, real };
}

/**
 * An edit, deletion or move inside the vault folder while the agent may change its notes directly (contract.ts vaultWrite;
 * the owner, 2026-11-10): a note (path-policy.ts vaultPlace: .md, .markdown or .txt, no dot-folder or dot-file on the way, no
 * credential-like name) is open as any path is; the vault folder itself, a folder in it (a deletion or move would take
 * whatever it holds along, attachments and settings included), .obsidian, .git, .trash, any dot-folder and a file that is
 * not a note are closed. undefined: the path is not in the vault.
 */
function vaultWritePlace(placed: Place, vault: readonly string[]): 'open' | 'closed' | 'held' | undefined {
  const place = vaultPlace(vault, [placed.at, placed.real]);
  if (!place) return undefined;
  if (place !== 'note') return 'closed';
  return placed.place === 'open' ? 'open' : 'held';
}

/**
 * A read or search inside the vault folder while the owner lets agents read the whole vault (contract.ts vaultRead): its
 * notes stay readable as before; its .obsidian and .trash folders, any .git and files that look like credentials stay
 * closed (the exclusions grok.ts VAULT_NOT_NOTES keeps); a folder there waits for the person, since a search of it would go
 * into those. undefined: the path is not in the vault.
 */
function vaultReadPlace(placed: Place, vault: readonly string[]): 'open' | 'closed' | 'held' | undefined {
  const target = placed.real ?? placed.at;
  const inside = [target, placed.at].flatMap(p => vault.filter(v => isInside(v, p)).map(v => path.relative(v, p)));
  if (!inside.length) return undefined;
  for (const rel of inside) {
    const parts = rel.split(/[\\/]/).map(s => s.toLowerCase());
    if (parts[0] === '.obsidian' || parts[0] === '.trash' || parts.includes('.git')) return 'closed';
  }
  if (looksLikeSecretPath(target) || looksLikeSecretPath(placed.at)) return 'closed';
  // only a path placeOf resolved part by part is asked about (review of 2026-11-10): one it could not place stays with the
  // person, without the filesystem being asked anything about it
  if (!placed.real) return 'held';
  try { if (!fs.statSync(placed.real).isFile()) return 'held'; } catch { return 'held'; }
  return placed.place === 'open' ? 'open' : 'held';
}

export interface AcpRequest {
  approvals: Approvals; kind: string; locations?: unknown; rawInput?: unknown;
  /** The agent's writable scope, its folder first (relative paths resolve against it), then its writable approved locations. */
  roots: readonly string[];
  /** Folders it may read and search inside as inside its scope, never change (2026-11-20): its read-only approved locations
   * and the attachment folders of this send. */
  readRoots?: readonly string[];
  /** Agentic OS's protected folders (RuntimeSpec.protectedRoots: the app's data and code, provider settings, the vault). */
  protectedRoots?: readonly string[];
  /** Direct reading of the vault folder this turn (RuntimeSpec.vaultRead): its notes may be read. */
  vaultRead?: { path: string };
  /** Direct writing of the vault's notes this turn (RuntimeSpec.vaultWrite): its notes may also be changed. */
  vaultWrite?: { path: string };
  /** More folders or files closed to this runtime (Grok: its own sign-in file). */
  closed?: readonly string[];
  /** What a read or a search never walks into, named (RuntimeSpec.searchProtected): the folders that hold the owner's
   * secrets or private data. Absent: the protected folders. */
  searchProtected?: ReadonlyArray<ProtectedPlace>;
  /** The owner's home folder, whose provider and credential folders a read or search of a folder holding them would reach
   * (path-policy.ts OWNER_PRIVATE_FOLDERS); the real one unless a test names another. */
  home?: string;
  /** The modes this turn may run in (review of 2026-11-11): a switch_mode request to any other is refused with the reason,
   * since the turn would be stopped for it the moment the runtime reported it; known: the modes the runtime reported. */
  modes?: { allowed: readonly string[]; known?: readonly string[] };
  /** The request's options, for the mode a switch_mode request is named after (switchTarget). */
  options?: readonly AcpPermissionOption[];
  /** The agent has its Edit role's tools (a role that writes, Edit or Test; or, since 2026-11-12, Trusted in Standard Local in
   * any role: shared/access.ts editingTools). Set to Trusted as well, it runs its own commands unconfined, so it runs open:
   * settings folders such as .git and .claude are refused only as the home folder's credential stores. */
  writes?: boolean;
}
export type AcpAnswer = { answer: 'allow' | 'refuse'; why: string } | { answer: 'ask'; note?: string };

/**
 * The mode a switch_mode request would put the runtime in, when the request says: a mode named in its raw input, or the mode
 * its one-time approval is named after (ACP adapters name a mode switch's options after the modes: default, acceptEdits,
 * plan). Only a name among `known` counts from an option. undefined: it does not say.
 */
export function switchTarget(rawInput: unknown, options: readonly AcpPermissionOption[] | undefined, known: readonly string[]): string | undefined {
  const raw = rawInput && typeof rawInput === 'object' ? rawInput as Record<string, unknown> : {};
  for (const key of ['mode', 'modeId', 'mode_id', 'targetMode', 'target_mode', 'newMode']) if (typeof raw[key] === 'string' && raw[key]) return (raw[key] as string).slice(0, 40);
  const once = options?.find(o => o.kind === 'allow_once' && typeof o.optionId === 'string');
  const id = once ? String(once.optionId) : undefined;
  return id && known.some(k => k.toLowerCase() === id.toLowerCase()) ? id.slice(0, 40) : undefined;
}
/** Mode words ACP runtimes use, so a switch's one-time option named after one is read as the mode it switches to. */
const MODE_WORDS = ['default', 'plan', 'acceptEdits', 'accept_edits', 'auto', 'dontAsk', 'bypassPermissions', 'yolo', 'always-approve'];

/**
 * How Agentic OS answers an ACP permission request itself (2026-11-10, approvals for Grok and Local · Hermes; review of the
 * same day). The role's refusals and the network's come before this.
 * - Refused, whatever the approvals (Ask, Within scope or Trusted), when any path the request names is in the vault folder
 *   or a protected folder, by its spelling or its real path, or (for a read, a search, an edit, a deletion or a move) is a
 *   folder that holds one of them or one of the owner's provider and credential folders in his home folder: a search of
 *   the vault's parent or of the home folder goes through them, and deleting or moving such a folder takes them along
 *   (review of 2026-11-10; the vault counts here even while an agent may read or change its notes, unless the path is in
 *   the vault itself, where the rules below decide). For a read or a search only the folders that hold the owner's secrets
 *   or private data count (searchProtected: not the app's code or runtime folders), and the refusal names them and says to
 *   search beside them (third review). A request that works on files is refused, too, for what Claude's own file tools
 *   refuse: a name that looks like it holds credentials and a credential store of the home folder (before the third
 *   review, Trusted gave a yes to ~/.config/gh/hosts.yml or ~/.aws/config), a file with more than one hard link, and, for an
 *   agent that does not run open, any settings folder on its way (.git, .claude, .config and the like; an agent set to
 *   Trusted runs its own commands unconfined, in any role since 2026-11-12, so its projects' ones are open to it). The
 *   vault is closed even while the owner lets agents read it: only a read or search of a note there is not refused. While
 *   the agent may change notes directly (vaultWrite: Trusted, and the owner's grant; the owner, 2026-11-10) an edit, deletion
 *   or move of a note there is not refused either (vaultWritePlace); a folder of it, .obsidian, .git, .trash, a dot-folder
 *   and a file that is not a note still are. Any other agent changes a note through vault_propose.
 * - A change of the runtime's mode, whatever the approvals: refused with the reason when it would switch to a mode the turn
 *   is stopped for (modes; review of 2026-11-11), otherwise put to the person with what a yes to another mode does.
 * - Trusted: a one-time yes to any other request, except that a file request whose paths are not all known
 *   (acpRequestPaths) or that names a path this check cannot place goes to the person.
 * - Within scope: a one-time yes to a read, search, edit, deletion or move whose every path is known and inside its roots,
 *   checked the way the app's own file tools are (canonicalInRoots: no links out, never a protected folder, .git or a
 *   secret-looking name), and never its folder itself for a deletion or move. Anything else goes to the person.
 */
export function acpAnswer(input: AcpRequest): AcpAnswer {
  const { kind, approvals } = input, base = input.roots[0]!;
  const stated = input.vaultWrite ?? input.vaultRead;
  const vault = stated ? vaultSpellings(stated.path) : [];
  const closed = [...(input.protectedRoots ?? []), ...vault, ...(input.closed ?? [])];
  const reads = kind === 'read' || kind === 'search', change = WRITE_KINDS.has(kind);
  // what a read or a search may not be inside (2026-11-11, as Claude's Read: claude.ts readClosed): the folders that hold the
  // owner's secrets or private data (searchProtected), the vault and this runtime's own closed files; the app's own code and
  // the runtime's folder hold nothing secret and stay closed to everything else
  const closedForKind = reads && input.searchProtected ? [...input.searchProtected.map(p => p.path), ...vault, ...(input.closed ?? [])] : closed;
  // a read of the vault's notes (and with vaultWrite a change of them) is checked against the other closed folders, then
  // by vaultReadPlace or vaultWritePlace
  const opens = vault.length > 0 && (reads || (change && !!input.vaultWrite));
  const same = (a: string, b: string) => isInside(a, b) && isInside(b, a);
  const closedForThis = opens ? closedForKind.filter(root => !vault.some(v => same(v, root))) : closedForKind;
  // what a folder may not hold (third review of 2026-11-10): for a read or a search, the folders that hold the owner's
  // secrets or private data (searchProtected; the app's code and runtime folders are not among them), the vault and this
  // runtime's own closed files; for a change, every closed folder, which a deletion or move would take along; and for both
  // the home folder's credential folders (searchReaches adds those). Named in the refusal, never what they hold.
  const what = (p: string): ProtectedPlace => ({ path: p, what: input.searchProtected?.find(s => same(s.path, p))?.what ?? (vault.some(v => same(v, p)) ? 'your notes vault' : (input.closed ?? []).some(c => same(c, p)) ? 'this runtime\'s own sign-in' : 'one of Lattice Aspect\'s protected folders') });
  const readPlaces: ProtectedPlace[] = [...(input.searchProtected ?? (input.protectedRoots ?? []).map(what)), ...vault.map(what), ...(input.closed ?? []).map(what)];
  const changePlaces = closed.map(what);
  const inOpenVault = (p: string) => opens && vault.some(v => isInside(v, p));
  const holds = (p: string): ProtectedPlace[] => {
    if (!reads && !change) return [];
    // in the vault an agent may read or change, the vault's own rules decide (vaultReadPlace, vaultWritePlace)
    const places = (reads ? readPlaces : changePlaces).filter(pl => !(inOpenVault(p) && vault.some(v => same(v, pl.path))));
    return searchReaches([p], places, input.home);
  };
  // what Claude's own file tools refuse by name or as a hard link, refused for these runtimes too (item 4); in the vault an
  // agent may read or change, its own rules say the same in their words. An agent that runs open (Trusted, with its Edit
  // role's tools: any role since 2026-11-12) is refused a settings folder only as the home folder's credential store; a confined one is refused any, and
  // told why in one line when that is the only reason ('settings')
  const files = (p: string) => FILE_KINDS.has(kind) && !inOpenVault(p);
  const open = approvals === 'trusted' && input.writes === true;
  const named = (p: string): 'name' | 'settings' | undefined => {
    if (!files(p)) return undefined;
    if (looksLikeSecretPath(p) || settingsFolderRefused(p, true, input.home)) return 'name';
    return !open && settingsFolderRefused(p, false, input.home) ? 'settings' : undefined;
  };
  const { paths, complete } = acpRequestPaths(kind, input.locations, input.rawInput, base);
  let held = false;
  for (const raw of paths) {
    const placed = placeOf(raw, base, closedForThis, holds, files, named);
    const inVault = placed.place !== 'closed' && opens ? (change ? vaultWritePlace(placed, vault) : vaultReadPlace(placed, vault)) : undefined;
    const where = inVault ?? placed.place;
    if (where === 'closed') {
      const at = placed.at.slice(0, 300);
      if (inVault) return { answer: 'refuse', why: `It names ${at} in your notes vault, which is not ${change ? 'a note an agent may change' : 'a note'}: .obsidian, .git, .trash, any dot-folder, a folder of the vault itself, files that are not notes and files that look like credentials stay closed, whatever its approvals.` };
      if (placed.holds) return { answer: 'refuse', why: `It names ${at}, which holds ${nameProtected(placed.holds)}: ${reads ? `no agent's search or read goes there, so read or search the folders beside ${placed.holds.length === 1 ? 'it' : 'them'} instead` : `a deletion or move of it would take ${placed.holds.length === 1 ? 'it' : 'them'} along, and no agent changes ${placed.holds.length === 1 ? 'that' : 'those'}`}, whatever its approvals (your notes vault and Lattice Aspect's protected folders stay closed to agents).` };
      if (placed.refused === 'name') return { answer: 'refuse', why: `It names ${at}, which Lattice Aspect keeps from every agent's file tools (Claude's too), as it keeps your notes vault and its own protected folders: a credential folder of your home folder (.claude, .codex, .ssh, .aws, .azure, .config, .kube, .docker) or a name that looks like it holds credentials, whatever its approvals.` };
      if (placed.refused === 'settings') return { answer: 'refuse', why: `It names ${at}, in a settings folder such as .git or .claude: Lattice Aspect opens those to an agent's file tools only when it is set to Trusted, so that it runs its own commands, since it could read them that way anyway.` };
      if (placed.refused === 'link') return { answer: 'refuse', why: `It names ${at}, a file with more than one hard link, which Lattice Aspect keeps from every agent's file tools (Claude's too), as it keeps your notes vault and its own protected folders: it cannot be told from the file it shares, whatever its approvals.` };
      return { answer: 'refuse', why: `It names ${at}, inside your notes vault or one of Lattice Aspect's protected folders: ${reads ? 'those stay closed to agents' : input.vaultWrite ? 'those stay closed to agents (a note of the vault it may change)' : 'no agent changes a protected folder, and only an agent set to Trusted that you let change your notes changes a note directly (this one proposes a change with vault_propose)'}, whatever its approvals.` };
    }
    if (where === 'held') held = true;
  }
  // a change of the runtime's mode (review of 2026-11-11): to a mode this turn is stopped for (input.modes), refused with the
  // reason rather than put to the person, whose yes would only end the turn; to one it may run in, or one the request does
  // not name, asked, saying what a yes to another mode does
  if (kind === 'switch_mode') {
    if (!input.modes) return { answer: 'ask' };
    const allowed = input.modes.allowed, target = switchTarget(input.rawInput, input.options, [...allowed, ...(input.modes.known ?? []), ...MODE_WORDS]);
    if (target && !allowed.some(m => m.toLowerCase() === target.toLowerCase())) return { answer: 'refuse', why: `It would switch to mode "${target}", in which it does not ask before it acts; this turn runs only in ${allowed.join(' or ')}, and would be stopped the moment it switched.` };
    return { answer: 'ask', note: `A switch to any mode but ${allowed.join(' or ')} stops this turn.` };
  }
  if (approvals === 'trusted') return held || (FILE_KINDS.has(kind) && !complete) ? { answer: 'ask' } : { answer: 'allow', why: 'Its approvals are Trusted.' };
  if (approvals !== 'scoped' || !(WRITE_KINDS.has(kind) || REVIEW_KINDS.has(kind)) || !complete || held) return { answer: 'ask' };
  const own = kind === 'delete' || kind === 'move' ? input.roots.map(r => managedRoot(r, input.protectedRoots)).filter((r): r is string => !!r) : [];
  const scope = REVIEW_KINDS.has(kind) ? [...input.roots, ...(input.readRoots ?? [])] : input.roots;
  for (const raw of paths) {
    const real = canonicalInRoots(scope, raw, input.protectedRoots);
    if (!real || own.some(r => isInside(real, r))) return { answer: 'ask' };
  }
  return { answer: 'allow', why: input.roots.length > 1 || input.readRoots?.length ? 'Its approvals are Within scope and every path it named is inside its folder or an approved location.' : 'Its approvals are Within scope and every path it named is inside its folder.' };
}

/** Hermes can stream an answer and then resend that exact answer with its file verifier appended.
 * Only the verifier is new. Ordinary chunks, including repeated words, still pass through verbatim. */
export function hermesTextDelta(previous: string, chunk: string): string {
  if (!previous || chunk.length <= previous.length || !chunk.startsWith(previous)) return chunk;
  const tail = chunk.slice(previous.length);
  return /^\s*⚠\uFE0F? File-mutation verifier: /.test(tail) ? tail : chunk;
}

/** Maps session/update notifications of the current turn onto the sink. One text item per run of message chunks. */
export class AcpUpdates {
  private item = 0;
  private open?: string;
  private hermesText = '';
  private tools = new Map<string, string>();
  /** Per tool call: the kind it was given and, for one that works on files (a read, a search, an edit, a deletion or a move),
   * the paths it names. Both may be said only on its first update, and an update that completes it may carry neither, so
   * they are kept for the call (upgrade plan 3.3: Live Activity reads the kind and the paths of every call, not only of a
   * change). */
  private calls = new Map<string, { kind?: string; paths: string[]; rawInput?: Record<string, unknown> }>();
  /** The tool calls whose permission request Agentic OS answered with a refusal (its own, or the person's Deny through it;
   * review of package 3.3): every later report of such a call carries refused, so Live Activity never shows it applied on
   * the runtime's word alone. */
  private refusedCalls = new Set<string>();
  private diagnostics = 0;
  constructor(private readonly sink: RuntimeSink, private readonly turnId: () => string, private readonly label: string) {}
  closeText(): void { if (this.open) { this.sink.messageCompleted?.(this.open); this.open = undefined; } }
  /** Agentic OS answered the permission request of this tool call with a refusal. */
  refused(toolCallId: unknown): void { const id = str(toolCallId, 120); if (id && this.refusedCalls.size < 1000) this.refusedCalls.add(id); }
  update(u: AcpUpdate): 'text' | 'tool' | 'other' {
    const kind = String(u.sessionUpdate ?? '');
    if (kind === 'agent_message_chunk') {
      const c = u.content as { type?: unknown; text?: unknown } | undefined;
      if (c && c.type === 'text' && typeof c.text === 'string' && c.text) {
        if (!this.open) { this.open = `msg-${++this.item}`; this.hermesText = ''; }
        const text = this.label === 'Hermes' ? hermesTextDelta(this.hermesText, c.text) : c.text;
        if (this.label === 'Hermes') this.hermesText += text;
        this.sink.event({ kind: 'text', text, nativeTurnId: this.turnId(), itemId: this.open });
      }
      return 'text';
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.closeText();
      const id = str(u.toolCallId, 120) ?? `tool-${++this.item}`;
      const title = str(u.title, 160) ?? this.tools.get(id) ?? 'tool';
      if (kind === 'tool_call') this.tools.set(id, title);
      const status = String(u.status ?? (kind === 'tool_call' ? 'pending' : ''));
      const phase = status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'started';
      // a call that works on files carries the paths its own tool call names (locations and its input's path fields, as the
      // permission check reads them): for an edit, deletion or move the evidence that a note changed during the turn was this
      // agent's (vault/direct-writes.ts), and for every such call what Live Activity shows (activity/normalize.ts parseManaged)
      const named = acpRequestPaths(String(u.kind ?? ''), u.locations, u.rawInput, '.').paths.slice(0, 32);
      const before = this.calls.get(id), stated = str(u.kind, 40);
      const toolKind = stated ?? before?.kind;
      // what the call says beyond its title (2026-12-01, the turn's rows): its input as its first report gave it, kept for its
      // later ones, and its output, exit code and diffs as each report gives them (acpCallRecord)
      const record = acpCallRecord(u), rawInput = record.rawInput ?? before?.rawInput;
      // an edit that names its files only in its output (Hermes' patch: "Files: `a`, `b`", measured 2026-12-01) names them so
      const told = toolKind && WRITE_KINDS.has(toolKind) && !named.length && !before?.paths.length ? outputFiles(record.output) : [];
      const paths = toolKind && FILE_KINDS.has(toolKind) ? [...new Set([...(before?.paths ?? []), ...named, ...told])].slice(0, 32) : [];
      // (a report that names nothing at all, Hermes' "edit-approval-1" titled "tool", is its approval's own bookkeeping: it is
      // still recorded, since its completion is what settles the request card, and the conversation does not draw it)
      if (before || this.calls.size < 1000) this.calls.set(id, { ...(toolKind ? { kind: toolKind } : {}), paths, ...(rawInput ? { rawInput } : {}) });
      const change = !!toolKind && WRITE_KINDS.has(toolKind);
      if (kind === 'tool_call_update' && phase === 'started') return 'tool';
      this.sink.event({ kind: change ? 'change' : 'tool', text: title, sourceId: `${id}:${phase}`, itemId: id, nativeTurnId: this.turnId(), detail: { phase, tool: title, ...(toolKind ? { toolKind } : {}), ...(paths.length ? { paths } : {}), ...(this.refusedCalls.has(id) ? { refused: true } : {}),
        ...(rawInput ? { rawInput } : {}), ...(record.output ? { output: record.output } : {}), ...(record.outputCut ? { outputCut: true } : {}), ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}), ...(record.diffs ? { diffs: record.diffs } : {}) } });
      return 'tool';
    }
    if (kind === 'usage_update') {
      this.sink.event({ kind: 'usage', text: 'Provider usage report', detail: { ...(typeof u.used === 'number' ? { used: u.used } : {}), ...(typeof u.size === 'number' ? { size: u.size } : {}), ...(u.cost && typeof u.cost === 'object' ? { cost: u.cost } : {}) } });
      return 'other';
    }
    // reasoning, plans, mode, command and config updates carry nothing the conversation shows
    if (['agent_thought_chunk', 'plan', 'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update', 'user_message_chunk'].includes(kind)) return 'other';
    if (this.diagnostics++ < 20) this.sink.event({ kind: 'diagnostic', text: `Unmapped ${this.label} update: ${kind.slice(0, 60) || 'unknown'}` });
    return 'other';
  }
}

export const requestId = () => randomUUID();
