import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../../lib/http.js';
import { mcpNameValid, type McpServerInfo } from '../../../shared/access.js';
import type { Backend } from '../../../shared/unified.js';
import { subscriptionProfile } from './codex-profile.js';
import { managedOnly } from '../../../shared/crew-runtimes.js';

/**
 * MCP servers from the user's own configuration (2026-10-13, the owner’s daily-driver plan, gap 1): an agent may use the
 * servers named in its permissions (ManagedConfig.mcp, access contract 4), every other one stays off for it.
 *
 * Discovery reads names and the facts that carry no secret (transport, a URL without credentials or query, the command's
 * file name), from Claude Code's user configuration (~/.claude.json, or .claude.json in CLAUDE_CONFIG_DIR: its top-level
 * "mcpServers", user scope) and Codex's config.toml ([mcp_servers.<name>] tables). Arguments, environment and headers are
 * never read for discovery, stored, logged or returned.
 *
 * At a turn, Codex reads its own configuration: Agentic OS only leaves the named servers switched on. Claude runs with
 * strictMcpConfig, so the named definitions are handed to it whole (claudeMcpDefinitions): their arguments, environment
 * and headers pass through unread, exactly as written in the user's file, and are never kept. The SDK hands them to the
 * claude process as its --mcp-config argument, so for that turn they are visible in its command line to the user's own
 * processes (as they are to anything that can read the user's file); Agentic OS never records them. Local · Hermes
 * (2026-11-11) is handed the named definitions whole as well, from the Claude, Codex or Gemini file (ownerMcpDefinitions),
 * over ACP on its stdin rather than a command line; they are never recorded either.
 */
/** antigravity (2026-11-08): agy's global ~/.gemini/config/mcp_config.json, for Nebula Standard Local; absent: that default.
 * grok and cursor (mcp-reach, 2026-11-13): their own files (Grok's config.toml, Cursor's mcp.json), read only to say which
 * of their local servers nothing is listening at (grokMcpServers, cursorMcpServers); absent: their defaults. */
export interface McpSources { claude: string; codex: string; antigravity?: string; grok?: string; cursor?: string }
export const agyMcpFile = (home = os.homedir()): string => path.join(home, '.gemini', 'config', 'mcp_config.json');
const grokConfigFile = (env: NodeJS.ProcessEnv = process.env) => path.join(path.resolve(env.GROK_HOME?.trim() || path.join(os.homedir(), '.grok')), 'config.toml');
export function mcpSources(env: NodeJS.ProcessEnv = process.env): McpSources {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim();
  return { claude: claudeDir ? path.join(claudeDir, '.claude.json') : path.join(os.homedir(), '.claude.json'), codex: path.join(subscriptionProfile(env).home, 'config.toml'), antigravity: agyMcpFile(), grok: grokConfigFile(env) };
}

/** A definition handed to Claude for one turn: the user's own, with only the keys its transport uses. */
export type UserMcpDefinition = { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> } | { type: 'http' | 'sse'; url: string; headers?: Record<string, string> };

const MAX_FILE = 16 * 1024 * 1024;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
/** A part of a URL's path that may be a key (review of Local · Strata's MCP servers, 2026-11-11): a segment of 16 characters
 * or more, or of 6 or more that holds a digit, as in …/mcp/s/<key>/mcp. */
const keyLike = (segment: string) => segment.length >= 16 || (segment.length >= 6 && /\d/.test(segment));
/** Those parts of a URL's path, as written and decoded: never shown, and hidden wherever they turn up in a Local · Strata
 * turn's reasons and results (local-mcp.ts). */
export function urlPathSecrets(u: URL): string[] {
  return u.pathname.split('/').filter(keyLike).flatMap((s) => { let d = s; try { d = decodeURIComponent(s); } catch { /* as written */ } return d === s ? [s] : [s, d]; });
}
/** A URL's path as shown: each part that may be a key replaced by [hidden]. */
export const shownPath = (u: URL): string => u.pathname.split('/').map((s) => (keyLike(s) ? '[hidden]' : s)).join('/');
/** A URL as shown: scheme, host, port and path (a part of it that may be a key hidden); never credentials, query or fragment. */
function shownUrl(raw: unknown): { endpoint?: string; local: boolean } {
  if (typeof raw !== 'string') return { local: false };
  try { const u = new URL(raw); return { endpoint: `${u.protocol}//${u.host}${shownPath(u)}`, local: LOOPBACK.has(u.hostname.toLowerCase()) || /^127\./.test(u.hostname) }; } catch { return { local: false }; }
}
const shownCommand = (raw: unknown) => typeof raw === 'string' && raw.trim() ? path.win32.basename(raw.trim()) : undefined;
const display = (file: string) => { const home = os.homedir(); return file.toLowerCase().startsWith(home.toLowerCase()) ? `~${file.slice(home.length)}` : file; };
function readText(file: string): string | undefined {
  try { const st = fs.statSync(file); if (!st.isFile() || st.size > MAX_FILE) return undefined; return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}
/**
 * The "mcpServers" of a JSON configuration (Claude Code's ~/.claude.json, agy's mcp_config.json), parsed once for the file
 * as it is: kept by its path, size and modification time, so a changed file is read again (package G, 2026-11-13: a Claude
 * turn that names servers read and parsed the whole ~/.claude.json twice, once to list them and once for the definitions).
 * Only that part is kept, never the rest of the file, and for SERVERS_KEPT_MS at most, so the definitions (whose arguments,
 * environment and headers pass through unread) are not held in memory beyond the reads they serve. undefined: unreadable,
 * empty or not JSON. Callers never change what it returns; whoever hands definitions on copies them (jsonServers).
 */
const SERVERS_KEPT_MS = 10_000;
const serversRead = new Map<string, { stamp: string; at: number; servers: unknown }>();
function serversIn(file: string): unknown {
  let stamp: string;
  try { const st = fs.statSync(file); stamp = `${st.size}:${st.mtimeMs}:${st.ino}:${st.isFile()}`; } catch { serversRead.delete(file); return undefined; }
  const kept = serversRead.get(file);
  if (kept && kept.stamp === stamp && Date.now() - kept.at < SERVERS_KEPT_MS) return kept.servers;
  const text = readText(file);
  let servers: unknown;
  try { servers = text === undefined || !text.trim() ? undefined : (JSON.parse(text) as { mcpServers?: unknown })?.mcpServers; } catch { servers = undefined; }
  serversRead.set(file, { stamp, at: Date.now(), servers });
  if (serversRead.size > 8) serversRead.delete(serversRead.keys().next().value!);
  return servers;
}
const usable = (name: string): Pick<McpServerInfo, 'available' | 'reason'> => mcpNameValid(name) ? { available: true } : { available: false, reason: 'Its name cannot be used safely here (letters, digits, "-" and single "_" separators).' };

/** Claude Code's user-scope servers. The file also holds account state: only "mcpServers" is looked at. */
function claudeServers(file: string): McpServerInfo[] {
  const defs = serversIn(file);
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) return [];
  const source = `Claude (${display(file)})`;
  return Object.entries(defs as Record<string, any>).slice(0, 100).map(([name, d]): McpServerInfo => {
    const type = d?.type ?? (typeof d?.command === 'string' ? 'stdio' : undefined);
    if (type === 'stdio') return { name, source, transport: 'stdio', ...(shownCommand(d?.command) ? { endpoint: shownCommand(d.command) } : {}), local: true, ...usable(name), ...(typeof d?.command !== 'string' ? { available: false, reason: 'Its definition has no command.' } : {}) };
    if (type === 'http' || type === 'sse') { const u = shownUrl(d?.url); return { name, source, transport: type, ...(u.endpoint ? { endpoint: u.endpoint } : {}), local: u.local, ...usable(name), ...(!u.endpoint ? { available: false, reason: 'Its definition has no valid URL.' } : {}) }; }
    return { name, source, transport: 'unknown', local: false, available: false, reason: `Its transport (${String(type ?? 'none').slice(0, 20)}) is not supported for managed agents.` };
  });
}

/** Codex's [mcp_servers.<name>] tables, read line by line: only the table names and their url, command and enabled keys.
 * Sub-tables (env, headers) and every other key are skipped unread. label: whose file it is (Grok's has the same tables). */
function codexServers(file: string, label = 'Codex'): McpServerInfo[] {
  const text = readText(file); if (text === undefined) return [];
  const source = `${label} (${display(file)})`, found = new Map<string, { url?: string; command?: string; enabled?: boolean }>();
  let current: string | undefined;
  const value = (raw: string) => { const m = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(raw); return m ? (m[1] !== undefined ? m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"') : m[2]) : undefined; };
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      const m = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(header[1]!);
      current = m ? (m[1] ?? m[2] ?? m[3]) : undefined;
      if (current && !found.has(current) && found.size < 100) found.set(current, {});
      continue;
    }
    const entry = current ? found.get(current) : undefined; if (!entry) continue;
    const kv = /^\s*(url|command|enabled)\s*=\s*(.*)$/.exec(line); if (!kv) continue;
    if (kv[1] === 'enabled') entry.enabled = /^\s*true\b/.test(kv[2]!) ? true : /^\s*false\b/.test(kv[2]!) ? false : entry.enabled;
    else entry[kv[1] as 'url' | 'command'] = value(kv[2]!);
  }
  return [...found].map(([name, e]): McpServerInfo => {
    const off = e.enabled === false ? { available: false, reason: `It is switched off in your ${label} configuration; switch it on there first.` } : {};
    if (e.url !== undefined) { const u = shownUrl(e.url); return { name, source, transport: 'http', ...(u.endpoint ? { endpoint: u.endpoint } : {}), local: u.local, ...usable(name), ...off }; }
    if (e.command !== undefined) return { name, source, transport: 'stdio', ...(shownCommand(e.command) ? { endpoint: shownCommand(e.command) } : {}), local: true, ...usable(name), ...off };
    return { name, source, transport: 'unknown', local: false, ...usable(name), ...off, ...(e.enabled !== false ? { available: false, reason: 'Its definition is not in a form this view reads (url or command in its own table).' } : {}) };
  });
}

/** agy's mcp_config.json (its docs, 2026-11-08): "mcpServers" with command/args/env for stdio, serverUrl (or url) and
 * headers for a remote server, and a "disabled" flag. Only the name, command, URL and flag are looked at; env and headers
 * stay unread. An empty file (the owner’s today) lists none. label and tool: whose file it is (Cursor's mcp.json has the same
 * shape: mcp-reach). */
export function agyServers(file: string, label = 'Gemini', tool = 'agy'): McpServerInfo[] {
  const defs = serversIn(file);
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) return [];
  const source = `${label} (${display(file)})`;
  return Object.entries(defs as Record<string, any>).slice(0, 100).map(([name, d]): McpServerInfo => {
    const off = d?.disabled === true ? { available: false, reason: `It is switched off in your ${tool} configuration; switch it on there first.` } : {};
    if (typeof d?.command === 'string') return { name, source, transport: 'stdio', ...(shownCommand(d.command) ? { endpoint: shownCommand(d.command) } : {}), local: true, ...usable(name), ...off };
    const u = shownUrl(d?.serverUrl ?? d?.url);
    if (u.endpoint) return { name, source, transport: 'http', endpoint: u.endpoint, local: u.local, ...usable(name), ...off };
    return { name, source, transport: 'unknown', local: false, available: false, reason: 'Its definition has neither a command nor a serverUrl.' };
  });
}

/**
 * The MCP servers the Grok CLI starts by itself (mcp-reach, 2026-11-13; its README, 1.0.77): the [mcp_servers.<name>]
 * tables of its own config.toml (GROK_HOME, else ~/.grok), read as Codex's are, and Claude Code's ~/.claude.json, which it
 * loads beside them; a name in both is Grok's own. Project files (.grok/config.toml, .mcp.json) and plugins are not read.
 * Only for saying which of its local servers nothing is listening at: names, transport and address, nothing else.
 */
export function grokMcpServers(sources: McpSources): McpServerInfo[] {
  const own = codexServers(sources.grok ?? grokConfigFile(), 'Grok'), names = new Set(own.map((s) => s.name));
  return [...own, ...claudeServers(sources.claude).filter((s) => !names.has(s.name))].sort((a, b) => a.name.localeCompare(b.name));
}
/** The runtime a reason names when one of the owner's servers cannot be handed to it (2026-12-01: OpenCode's panel said
 * "… so it is not handed to Hermes."). */
const OWNER_RUNTIME: Record<'local' | 'grok' | 'opencode', string> = { local: 'Hermes', grok: 'Grok', opencode: 'OpenCode' };
/** The servers a runtime's own configuration defines, as the editor shows them. Never throws: an unreadable file lists none.
 * Local (2026-11-11): the owner's servers as Local · Hermes is handed them (ownerMcpServers); Local · Strata takes its own
 * reading of the same three configurations (local-mcp-servers.ts strataMcpServers, ManagedSessions.mcpServers with strata). */
export function discoverMcp(provider: Backend, sources: McpSources): McpServerInfo[] {
  if (provider === 'antigravity') return agyServers(sources.antigravity ?? agyMcpFile()).sort((a, b) => a.name.localeCompare(b.name));
  // Local · Hermes, and Grok and Cursor since 2026-11-20: the servers of the owner's Claude, Codex and Gemini configurations
  if (provider === 'local' || provider === 'grok' || provider === 'opencode') return ownerMcpServers(sources, OWNER_RUNTIME[provider]);
  if (provider === 'cursor' || managedOnly(provider)) return [];
  return (provider === 'claude' ? claudeServers(sources.claude) : codexServers(sources.codex)).sort((a, b) => a.name.localeCompare(b.name));
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');
const table = (v: unknown): v is Record<string, string> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string');
/** One Claude Code server definition as it can be handed on: only the keys its transport uses. undefined: not one of those. */
function claudeDefinitionOf(d: any): UserMcpDefinition | undefined {
  if (!d || typeof d !== 'object') return undefined;
  const type = d.type ?? (typeof d.command === 'string' ? 'stdio' : undefined);
  if (type === 'stdio' && typeof d.command === 'string' && (d.args === undefined || strings(d.args)) && (d.env === undefined || table(d.env))) return { type: 'stdio', command: d.command, ...(d.args ? { args: d.args } : {}), ...(d.env ? { env: d.env } : {}) };
  if ((type === 'http' || type === 'sse') && typeof d.url === 'string' && shownUrl(d.url).endpoint && (d.headers === undefined || table(d.headers))) return { type, url: d.url, ...(d.headers ? { headers: d.headers } : {}) };
  return undefined;
}
/** The definitions to hand on: a copy of what serversIn keeps, so what a turn is given (and whatever it does with it) is its
 * own, as when the file was parsed for it. */
const jsonServers = (file: string): Record<string, any> | undefined => {
  const parsed = serversIn(file);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? structuredClone(parsed) as Record<string, any> : undefined;
};

/** The named servers' definitions from Claude Code's user configuration, for one turn: only the keys its transport uses,
 * their values passed through unread. A named server that is gone or unusable stops the turn before anything starts. */
export function claudeMcpDefinitions(file: string, names: string[]): Record<string, UserMcpDefinition> {
  if (!names.length) return {};
  const defs = jsonServers(file);
  const out: Record<string, UserMcpDefinition> = {};
  for (const name of names) {
    const d = defs && Object.prototype.hasOwnProperty.call(defs, name) ? defs[name] : undefined;
    if (!mcpNameValid(name) || !d || typeof d !== 'object') throw coded(`The MCP server "${name}" named for this agent is no longer in your Claude configuration (${display(file)}). Nothing was started; remove it from its permissions or add it back.`, 'UNAVAILABLE');
    const def = claudeDefinitionOf(d);
    if (!def) throw coded(`The MCP server "${name}" in your Claude configuration is not a stdio, http or sse definition this integration can pass on. Nothing was started.`, 'UNSUPPORTED');
    out[name] = def;
  }
  return out;
}

// ---------------------------------------------------------------- Local · Hermes (the owner, 2026-11-11)

/**
 * The owner's MCP servers as Local · Hermes is handed them: the servers Connections lists, from his Claude, Codex and Gemini
 * configurations, with no configuration of their own (Hermes's own is neither read nor written). A name several of them
 * list is taken from the first that can hand it on, in that order, and `from` and `source` say which. A definition is
 * handed whole, its arguments, environment and headers as written, over ACP (stdin), never on a command line, and never
 * logged, stored or returned: what is shown is what discovery shows (names, transport, a URL without credentials, the
 * command's file name).
 */
type OwnerSource = 'claude' | 'codex' | 'antigravity';
const OWNER_ORDER: readonly OwnerSource[] = ['claude', 'codex', 'antigravity'];
const OWNER_LABEL: Record<OwnerSource, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini' };
type Definition = { definition: UserMcpDefinition; problem?: undefined } | { definition?: undefined; problem: string };

/** One TOML string at s[i] ("…" with its escapes, or '…'), on one line; undefined for a multi-line string or another form. */
function tomlString(s: string, i: number): { value: string; end: number } | undefined {
  if (s.startsWith("'''", i) || s.startsWith('"""', i)) return undefined;
  if (s[i] === "'") { const e = s.indexOf("'", i + 1); return e < 0 ? undefined : { value: s.slice(i + 1, e), end: e + 1 }; }
  if (s[i] !== '"') return undefined;
  const ESC: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j]!;
    if (c === '"') return { value: out, end: j + 1 };
    if (c !== '\\') { out += c; continue; }
    const n = s[j + 1] ?? '';
    if (ESC[n] !== undefined) { out += ESC[n]; j++; continue; }
    const width = n === 'u' ? 4 : n === 'U' ? 8 : 0, hex = s.slice(j + 2, j + 2 + width);
    if (!width || !/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== width) return undefined;
    try { out += String.fromCodePoint(parseInt(hex, 16)); } catch { return undefined; }
    j += 1 + width;
  }
  return undefined;
}
const skip = (s: string, i: number) => { while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++; return i; };
const endsLine = (s: string, i: number) => { const j = skip(s, i); return j >= s.length || s[j] === '#'; };
/** One TOML value as Codex's MCP tables write it, wholly on its line: a string, an array of strings, an inline table of
 * strings, a boolean or a number. undefined: any other form, a value that goes on to the next line among them. */
function tomlValue(s: string, i: number): unknown {
  i = skip(s, i);
  const done = (value: unknown, end: number) => (endsLine(s, end) ? value : undefined);
  if (s[i] === '"' || s[i] === "'") { const r = tomlString(s, i); return r ? done(r.value, r.end) : undefined; }
  if (s[i] === '[') {
    const items: string[] = [];
    for (let j = skip(s, i + 1); ;) {
      if (s[j] === ']') return done(items, j + 1);
      const r = tomlString(s, j); if (!r) return undefined;
      items.push(r.value); j = skip(s, r.end);
      if (s[j] === ',') { j = skip(s, j + 1); continue; }
      if (s[j] !== ']') return undefined;
    }
  }
  if (s[i] === '{') {
    const entries: Record<string, string> = {};
    for (let j = skip(s, i + 1); ;) {
      if (s[j] === '}') return done(entries, j + 1);
      const bare = /^[A-Za-z0-9_-]+/.exec(s.slice(j));
      const key = bare ? { value: bare[0], end: j + bare[0].length } : tomlString(s, j);
      if (!key) return undefined;
      j = skip(s, key.end); if (s[j] !== '=') return undefined;
      const v = tomlString(s, skip(s, j + 1)); if (!v) return undefined;
      entries[key.value] = v.value; j = skip(s, v.end);
      if (s[j] === ',') { j = skip(s, j + 1); continue; }
      if (s[j] !== '}') return undefined;
    }
  }
  const word = /^(true|false|[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?)/.exec(s.slice(i));
  if (!word) return undefined;
  return done(word[1] === 'true' ? true : word[1] === 'false' ? false : Number(word[1]!.replace(/_/g, '')), i + word[1]!.length);
}
/** Keys of a Codex MCP table that only shape how Codex itself waits for the server: not passed on, and nothing is lost. */
const CODEX_WAITS = new Set(['startup_timeout_sec', 'startup_timeout_ms', 'tool_timeout_sec']);
/**
 * Every [mcp_servers.<name>] of Codex's config.toml as a definition that can be handed on, read strictly: command, args and
 * env (inline, or its own [mcp_servers.<name>.env] table) for stdio; url and http_headers (inline or its own table) for http.
 * A server that uses anything else (bearer_token_env_var, env_vars, cwd, enabled_tools, disabled_tools, env_http_headers,
 * a multi-line value, any other key or table of its own) is not handed, with the reason, rather than handed differently
 * from how Codex runs it; one switched off there is not handed either.
 */
function codexDefinitions(file: string, runtime = 'Hermes'): Map<string, Definition> {
  const text = readText(file), out = new Map<string, Definition>();
  if (text === undefined) return out;
  type Raw = { keys: Record<string, unknown>; env: Record<string, string>; headers: Record<string, string>; problem?: string };
  const found = new Map<string, Raw>();
  let current: { raw: Raw; part: 'main' | 'env' | 'headers' } | undefined;
  const nameRe = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.([A-Za-z0-9_-]+))?$/;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const header = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      const m = nameRe.exec(header[1]!), name = m ? (m[1] ?? m[2] ?? m[3])! : undefined;
      if (!name) { current = undefined; continue; }
      if (!found.has(name)) { if (found.size >= 100) { current = undefined; continue; } found.set(name, { keys: {}, env: {}, headers: {} }); }
      const raw = found.get(name)!, sub = m![4];
      if (sub === undefined) current = { raw, part: 'main' };
      else if (sub === 'env' || sub === 'http_headers') current = { raw, part: sub === 'env' ? 'env' : 'headers' };
      else { raw.problem ??= `its Codex definition has a table of its own, ${sub}, which Lattice Aspect cannot pass on through ACP`; current = undefined; }
      continue;
    }
    if (!current || current.raw.problem) continue;
    const kv = /^\s*([A-Za-z0-9_-]+|"[^"]*")\s*=\s*(.*)$/.exec(line);
    if (!kv) { current.raw.problem = 'its Codex definition has a line in a form Lattice Aspect does not read (a dotted key or a value over several lines)'; continue; }
    const key = kv[1]!.replace(/^"|"$/g, ''), value = tomlValue(kv[2]!, 0);
    if (value === undefined) { current.raw.problem = `its Codex definition's ${key} is in a form Lattice Aspect does not read (it reads a value on one line)`; continue; }
    if (current.part !== 'main') {
      if (typeof value !== 'string') { current.raw.problem = `its Codex definition's ${current.part === 'env' ? 'env' : 'http_headers'} table holds a value that is not text`; continue; }
      current.raw[current.part][key] = value;
      continue;
    }
    current.raw.keys[key] = value;
  }
  for (const [name, raw] of found) {
    const k = raw.keys, other = Object.keys(k).filter((key) => !['command', 'args', 'env', 'url', 'http_headers', 'enabled'].includes(key) && !CODEX_WAITS.has(key));
    const no = (why: string) => out.set(name, { problem: `${why}, so it is not handed to ${runtime}.` });
    if (raw.problem) { no(raw.problem.charAt(0).toUpperCase() + raw.problem.slice(1)); continue; }
    if (k.enabled === false) { no('It is switched off in your Codex configuration'); continue; }
    if (other.length) { no(`Its Codex definition uses ${other.slice(0, 4).join(', ')}, which Lattice Aspect cannot pass on through ACP (${runtime} would run it differently from Codex)`); continue; }
    const env = { ...(k.env === undefined ? {} : table(k.env) ? k.env : { '': '' }), ...raw.env };
    const headers = { ...(k.http_headers === undefined ? {} : table(k.http_headers) ? k.http_headers : { '': '' }), ...raw.headers };
    if (Object.hasOwn(env, '') || Object.hasOwn(headers, '')) { no('Its Codex definition\'s env or http_headers is not a table of text'); continue; }
    if (typeof k.url === 'string') {
      if (k.command !== undefined || k.args !== undefined || Object.keys(env).length) { no('Its Codex definition has both a url and a command or environment'); continue; }
      if (!shownUrl(k.url).endpoint) { no('Its Codex definition has no valid URL'); continue; }
      out.set(name, { definition: { type: 'http', url: k.url, ...(Object.keys(headers).length ? { headers } : {}) } });
      continue;
    }
    if (typeof k.command === 'string') {
      if (k.args !== undefined && !strings(k.args)) { no('Its Codex definition\'s args is not a list of text'); continue; }
      if (Object.keys(headers).length) { no('Its Codex definition has http_headers beside a command'); continue; }
      out.set(name, { definition: { type: 'stdio', command: k.command, ...(strings(k.args) && k.args.length ? { args: k.args } : {}), ...(Object.keys(env).length ? { env } : {}) } });
      continue;
    }
    no('Its Codex definition has neither a command nor a url');
  }
  return out;
}
/** agy's mcp_config.json definitions (agyServers's file): command, args and env for stdio; serverUrl (or url) and headers
 * for a remote server, handed as http. A server switched off there is not handed. */
function agyDefinitions(file: string, runtime = 'Hermes'): Map<string, Definition> {
  const out = new Map<string, Definition>(), defs = jsonServers(file) ?? {};
  for (const [name, d] of Object.entries(defs).slice(0, 100)) {
    if (!d || typeof d !== 'object') { out.set(name, { problem: `Its definition in your agy configuration is not a set of fields, so it is not handed to ${runtime}.` }); continue; }
    if (d.disabled === true) { out.set(name, { problem: `It is switched off in your agy configuration, so it is not handed to ${runtime}.` }); continue; }
    if (typeof d.command === 'string' && (d.args === undefined || strings(d.args)) && (d.env === undefined || table(d.env))) { out.set(name, { definition: { type: 'stdio', command: d.command, ...(d.args?.length ? { args: d.args } : {}), ...(d.env && Object.keys(d.env).length ? { env: d.env } : {}) } }); continue; }
    const url = d.serverUrl ?? d.url;
    if (typeof d.command !== 'string' && typeof url === 'string' && shownUrl(url).endpoint && (d.headers === undefined || table(d.headers))) { out.set(name, { definition: { type: 'http', url, ...(d.headers && Object.keys(d.headers).length ? { headers: d.headers } : {}) } }); continue; }
    out.set(name, { problem: `Its definition in your agy configuration is not one Lattice Aspect can pass on (a command with text arguments and environment, or a serverUrl with text headers), so it is not handed to ${runtime}.` });
  }
  return out;
}
function claudeDefinitions(file: string, runtime = 'Hermes'): Map<string, Definition> {
  const out = new Map<string, Definition>();
  for (const [name, d] of Object.entries(jsonServers(file) ?? {}).slice(0, 100)) { const definition = claudeDefinitionOf(d); out.set(name, definition ? { definition } : { problem: `Its definition in your Claude configuration is not a stdio, http or sse one Lattice Aspect can pass on, so it is not handed to ${runtime}.` }); }
  return out;
}
const ownerDefinitions = (sources: McpSources, runtime = 'Hermes'): Record<OwnerSource, Map<string, Definition>> => ({ claude: claudeDefinitions(sources.claude, runtime), codex: codexDefinitions(sources.codex, runtime), antigravity: agyDefinitions(sources.antigravity ?? agyMcpFile(), runtime) });

/** Exact provenance for a background Watcher. Never substitute a different provider with the same server name. */
export function namedOwnerHttpServers(sources: McpSources, permissions: ReadonlyMap<string, ReadonlySet<string>>): Array<{ id: string; name: string; url: string; unavailable?: string }> {
  if (!permissions.size) return [];
  // Periodic revocation checks must not parse a whole large user settings file for each subscription.
  const bounded = (file: string) => {
    try { const st = fs.statSync(file); return st.isFile() && st.size <= 512 * 1024; } catch { return false; }
  };
  const agy = sources.antigravity ?? agyMcpFile();
  const claudeRows = bounded(sources.claude) ? jsonServers(sources.claude) : undefined;
  const agyRows = bounded(agy) ? jsonServers(agy) : undefined;
  const definitions: Record<OwnerSource, Map<string, Definition>> = {
    claude: claudeRows ? claudeDefinitions(sources.claude) : new Map(),
    codex: bounded(sources.codex) ? codexDefinitions(sources.codex) : new Map(),
    antigravity: agyRows ? agyDefinitions(agy) : new Map(),
  };
  const blockedCodex = () => codexServers(sources.codex);
  return [...permissions].flatMap(([name, runtimes]) => {
    if (!mcpNameValid(name)) return [];
    const configured = OWNER_ORDER.filter(from => definitions[from].has(name));
    return configured.flatMap(from => {
      // An owner-catalog runtime with an ambiguous name cannot establish which connection the permission referred to.
      if (!runtimes.has(from) && !(runtimes.has('local') && configured.length === 1)) return [];
      const row = definitions[from].get(name), d = row?.definition;
      const entry = { id: from + ':' + name, name: name + ' (' + OWNER_LABEL[from] + ')' };
      const raw = from === 'claude' ? claudeRows?.[name] : from === 'antigravity' ? agyRows?.[name] : undefined;
      if (raw?.disabled === true || raw?.enabled === false) return [];
      const oauth = raw && ['oauth', 'oauthClientId', 'oauthClientSecret', 'auth'].some(key => Object.hasOwn(raw, key));
      if (d?.type === 'http') {
        const unavailable = oauth || Object.keys(d.headers ?? {}).length ? 'This connection declares OAuth or credentials. The Watcher uses credential-free endpoints only.' : undefined;
        return [{ ...entry, url: d.url, ...(unavailable ? { unavailable } : {}) }];
      }
      if (from === 'codex' && /bearer_token_env_var|env_http_headers|oauth/i.test(row?.problem ?? '')) {
        const shown = blockedCodex().find(x => x.name === name && x.transport === 'http')?.endpoint;
        if (shown) return [{ ...entry, url: shown, unavailable: 'This connection declares OAuth or credentials. The Watcher uses credential-free endpoints only.' }];
      }
      return [];
    });
  });
}

/** The owner's servers as the Hermes permissions form and "every server" read them (ownerMcpServers above), each once. */
export function ownerMcpServers(sources: McpSources, runtime = 'Hermes', defs = ownerDefinitions(sources, runtime)): McpServerInfo[] {
  const lists: Record<OwnerSource, McpServerInfo[]> = { claude: claudeServers(sources.claude), codex: codexServers(sources.codex), antigravity: agyServers(sources.antigravity ?? agyMcpFile()) };
  const chosen = new Map<string, McpServerInfo & { from: OwnerSource }>(), others = new Map<string, OwnerSource[]>();
  for (const from of OWNER_ORDER) for (const listed of lists[from]) {
    const problem = listed.available ? defs[from].get(listed.name)?.problem : undefined;
    const s = { ...listed, ...(problem ? { available: false, reason: problem } : {}), from };
    const had = chosen.get(s.name);
    if (!had) { chosen.set(s.name, s); continue; }
    // the first that can hand it on wins; the others are named beside it
    if (!had.available && s.available) { others.set(s.name, [...(others.get(s.name) ?? []), had.from]); chosen.set(s.name, s); }
    else others.set(s.name, [...(others.get(s.name) ?? []), from]);
  }
  return [...chosen.values()].map((s) => {
    const also = others.get(s.name);
    const where = also?.map((o) => OWNER_LABEL[o]).join(' and ');
    return where ? { ...s, source: s.available ? `${s.source}; handed in place of the one of that name in ${where}` : `${s.source}; also listed by ${where}` } : s;
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The definitions of the servers a Local · Hermes turn is handed, read from the owner's configurations for this turn only
 * and never kept, each with the configuration it came from (the connection the hand-over record names). A named server
 * that is gone or cannot be handed on stops the turn before anything starts.
 */
export function ownerMcpDefinitions(sources: McpSources, names: string[], runtime = 'Hermes'): Record<string, { from: OwnerSource; definition: UserMcpDefinition }> {
  if (!names.length) return {};
  const defs = ownerDefinitions(sources, runtime), listed = ownerMcpServers(sources, runtime, defs);
  const out: Record<string, { from: OwnerSource; definition: UserMcpDefinition }> = {};
  for (const name of names) {
    const s = listed.find((x) => x.name === name);
    if (!mcpNameValid(name) || !s) throw coded(`The MCP server "${name}" named for this agent is no longer in your Claude, Codex or Gemini configuration. Nothing was started; remove it from its permissions or add it back.`, 'UNAVAILABLE');
    const d = s.from ? defs[s.from].get(name) : undefined;
    if (!s.available || !s.from || !d?.definition) throw coded(`The MCP server "${name}" cannot be handed to ${runtime}: ${s.reason ?? d?.problem ?? 'it is not usable here.'} Nothing was started.`, 'UNSUPPORTED');
    out[name] = { from: s.from, definition: d.definition };
  }
  return out;
}
