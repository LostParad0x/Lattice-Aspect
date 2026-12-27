import fs from 'node:fs';
import { claudeMcpDefinitions, discoverMcp, agyMcpFile, type McpSources, type UserMcpDefinition } from './mcp-servers.js';
import { editingTools, effectiveAccess, effectiveNetwork, mcpEvery, mcpNameValid } from '../../../shared/access.js';
import { mcpConnectionId } from '../../../shared/trust.js';
import { localRuntimeOf } from '../../../shared/local-runtimes.js';
import type { McpServerUser } from '../../../shared/connections.js';
import type { ManagedSession } from '../../../shared/unified.js';
import { STRATA_MCP_SOURCES, STRATA_MCP_SOURCE_LABEL, type StrataMcpServerInfo, type StrataMcpSource } from '../../../shared/strata-mcp.js';

/**
 * The MCP servers a Local · Strata agent may be given (the owner, 2026-11-11; shared/strata-mcp.ts): the ones
 * Connections lists from the owner's Claude, Codex and Gemini (agy) configurations, no new format. A name found in more
 * than one is taken from the first, in that order, where it is usable there, else from the first that names it; the form
 * says which, and which others name it too. Discovery reads what mcp-servers.ts reads (names and facts that carry no
 * secret); a definition (command, arguments, environment, URL, headers) is read only at a turn, for the servers that turn
 * starts, passed to the turn and never kept, logged or shown.
 */

export function strataMcpServers(sources: McpSources): StrataMcpServerInfo[] {
  const lists = STRATA_MCP_SOURCES.map((from) => ({ from, servers: discoverMcp(from, sources) }));
  const names = [...new Set(lists.flatMap((l) => l.servers.map((s) => s.name)))].sort((a, b) => a.localeCompare(b));
  return names.map((name) => {
    const all = lists.flatMap((l) => l.servers.filter((s) => s.name === name).map((s) => ({ from: l.from, s })));
    const pick = all.find((x) => x.s.available) ?? all[0]!;
    const also = all.filter((x) => x !== pick).map((x) => x.from);
    return { ...pick.s, from: pick.from, connection: mcpConnectionId(pick.from, name), ...(also.length ? { alsoIn: also } : {}) };
  });
}

/**
 * The Strata agents that use one server row of Connections (mcp:<runtime>:<name>), at their level: those whose
 * permissions name the server (or every server) where the name is that configuration's for Strata. applies: false in
 * Project Restricted, or for a remote server while its network is not On, with the reason.
 */
export function strataMcpUsers(sessions: ReadonlyArray<Pick<ManagedSession, 'id' | 'title' | 'provider' | 'config'>>, rowId: string, server: { name: string; local: boolean }, rows: readonly StrataMcpServerInfo[]): McpServerUser[] {
  if (rows.find((r) => r.name === server.name)?.connection !== rowId) return [];
  return sessions.filter((x) => x.provider === 'local' && localRuntimeOf(x.config) === 'strata').flatMap((x): McpServerUser[] => {
    const every = mcpEvery(x.config), level = x.config.mcpRead?.includes(server.name) ? 'read' as const : every || x.config.mcp?.includes(server.name) ? 'act' as const : undefined;
    if (!level) return [];
    const standard = effectiveAccess('local', x.config) === 'standard', network = effectiveNetwork(x.config) === 'on', applies = standard && (server.local || network);
    const note = !standard ? 'Local · Strata in Project Restricted is handed no MCP server.' : !server.local && !network ? 'A remote server: connected only while its network is On.' : !editingTools('local', x.config) ? 'Local · Strata, Review role below Trusted: only the tools marked as reading are offered.' : 'Local · Strata: Lattice Aspect is its MCP client and makes every call.';
    return [{ id: x.id, title: x.title, level, every, applies, note }];
  });
}

/** A definition for one turn: the owner's own, with only the keys its transport uses, and where it was read. A Codex server's
 * own tool switches come with it (enabled_tools, disabled_tools): a tool switched off there is not offered (review of
 * 2026-11-11). */
export type StrataMcpDefinition = UserMcpDefinition & { cwd?: string; enabledTools?: string[]; disabledTools?: string[] };

/**
 * The definitions of the named servers for one turn, each from the configuration strataMcpServers picks for it. Never
 * throws: a server whose definition cannot be read is in `missing` with the reason, and the turn goes on without it.
 */
export function strataMcpDefinitions(sources: McpSources, names: string[]): { defs: Record<string, StrataMcpDefinition>; missing: Record<string, string> } {
  const defs: Record<string, StrataMcpDefinition> = {}, missing: Record<string, string> = {};
  if (!names.length) return { defs, missing };
  const servers = strataMcpServers(sources);
  for (const name of names) {
    const s = servers.find((x) => x.name === name);
    if (!s) { missing[name] = 'It is no longer in your Claude, Codex or Gemini configuration.'; continue; }
    if (!s.available) { missing[name] = s.reason ?? 'It is not usable here.'; continue; }
    try {
      const def = s.from === 'claude' ? claudeMcpDefinitions(sources.claude, [name])[name]! : s.from === 'codex' ? codexDefinition(sources.codex, name) : agyDefinition(sources.antigravity ?? agyMcpFile(), name);
      defs[name] = def;
    } catch (error) { missing[name] = `${(error as Error).message}`.replace(/ Nothing was started\.?/, '').slice(0, 300); }
  }
  return { defs, missing };
}

const MAX_FILE = 16 * 1024 * 1024;
function text(file: string): string {
  const st = fs.statSync(file); if (!st.isFile() || st.size > MAX_FILE) throw new Error('The file is not one Lattice Aspect reads.');
  return fs.readFileSync(file, 'utf8');
}
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const table = (v: unknown): v is Record<string, string> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
const label = (from: StrataMcpSource) => STRATA_MCP_SOURCE_LABEL[from];

/** agy's mcp_config.json: command, args, env for a program; serverUrl (or url) and headers for a remote one. */
function agyDefinition(file: string, name: string): StrataMcpDefinition {
  const d = (JSON.parse(text(file)) as { mcpServers?: Record<string, any> })?.mcpServers?.[name];
  if (!mcpNameValid(name) || !d || typeof d !== 'object') throw new Error(`It is no longer in your ${label('antigravity')} configuration.`);
  if (typeof d.command === 'string' && (d.args === undefined || strings(d.args)) && (d.env === undefined || table(d.env))) return { type: 'stdio', command: d.command, ...(d.args ? { args: d.args } : {}), ...(d.env ? { env: d.env } : {}) };
  const url = d.serverUrl ?? d.url;
  if (typeof url === 'string' && (d.headers === undefined || table(d.headers))) return { type: 'http', url, ...(d.headers ? { headers: d.headers } : {}) };
  throw new Error(`Its definition in your ${label('antigravity')} configuration is not a command or a serverUrl Lattice Aspect can use.`);
}

/**
 * Codex's [mcp_servers.<name>] table, read as far as a server needs: command, args, env and cwd for a program; url,
 * http_headers, env_http_headers and bearer_token_env_var for a remote one; the env and http_headers sub-tables; and its
 * tool switches (enabled_tools, disabled_tools). A key it does not use is passed over once read exactly. Anything in the
 * server's own tables it cannot read exactly (a multi-line string, a dotted key, a value or a line it does not read, an
 * array of tables) makes the server unusable for Strata, with the reason, rather than started differently from how Codex
 * would start it (review of 2026-11-11): it never guesses. Lines inside another table's multi-line string are never taken
 * for a table header.
 */
export function codexDefinition(file: string, name: string, env: NodeJS.ProcessEnv = process.env): StrataMcpDefinition {
  const lines = text(file).split(/\r?\n/), shape = tomlLines(lines);
  const header = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/, arrayHeader = /^\s*\[\[\s*([^[\]]+?)\s*\]\]\s*(?:#.*)?$/;
  const ownParts = (h: string): string[] | undefined => { const parts = splitKey(h); return parts.length >= 2 && parts[0] === 'mcp_servers' && parts[1] === name ? parts : undefined; };
  const own = (h: string): string | undefined => { const parts = ownParts(h); return !parts ? undefined : parts.length === 2 ? '' : parts.length === 3 ? parts[2] : '?'; };
  const found: Record<string, unknown> = {}, sub: Record<string, Record<string, unknown>> = {}, problems: string[] = [];
  let section: string | undefined, body: string[] = [], seen = false;
  const flush = () => { if (section === undefined) return; const r = readPairs(body.join('\n')); problems.push(...r.problems); Object.assign(section === '' ? found : (sub[section] ??= {}), r.pairs); };
  lines.forEach((line, i) => {
    const at = shape[i]!;
    if (at.outside && /^\s*\[/.test(line)) {
      const a = arrayHeader.exec(line), m = a ? undefined : header.exec(line);
      flush(); body = [];
      if (a) { section = undefined; if (ownParts(a[1]!)) problems.push(`an array of tables ([[${a[1]!.trim().slice(0, 80)}]])`); return; }
      section = m ? own(m[1]!) : undefined; if (section === '') seen = true;
      return;
    }
    if (section !== undefined) { body.push(line); if (at.opens) problems.push('a multi-line string'); }
  });
  flush();
  if (!seen) throw new Error(`It is no longer in your ${label('codex')} configuration.`);
  // (a multi-line string named by its key where the reading reached it, else as the line scan saw it)
  const named = [...new Set(problems)].filter((p, _, all) => p !== 'a multi-line string' || !all.some((q) => q.startsWith('a multi-line string at ')));
  if (named.length) throw new Error(`Its table in your Codex configuration holds ${named.slice(0, 3).join(', ')}, which Lattice Aspect does not read exactly, so it does not start this server for Strata rather than start it differently from Codex. Codex itself is not affected.`);
  if (found.enabled === false) throw new Error('It is switched off in your Codex configuration.');
  for (const key of ['enabled_tools', 'disabled_tools'] as const) if (found[key] !== undefined && !strings(found[key])) throw new Error(`Its ${key} in your Codex configuration is not a list of tool names Lattice Aspect reads.`);
  const tools = { ...(strings(found.enabled_tools) ? { enabledTools: found.enabled_tools } : {}), ...(strings(found.disabled_tools) ? { disabledTools: found.disabled_tools } : {}) };
  const envTable = { ...(table(found.env) ? found.env : {}), ...(table(sub.env) ? sub.env as Record<string, string> : {}) };
  if ((found.env !== undefined && !table(found.env)) || (sub.env && !table(sub.env))) throw new Error('Its env in your Codex configuration is not a table of text values Lattice Aspect reads.');
  if (typeof found.command === 'string') {
    if (found.args !== undefined && !strings(found.args)) throw new Error('Its args in your Codex configuration are not a list of text values Lattice Aspect reads.');
    // env_vars: variables of the owner's own environment Codex passes to the server by name; the command tool's short list
    // does not carry them, so they are added here as Codex adds them (each a secret value from then on)
    if (found.env_vars !== undefined && !strings(found.env_vars)) throw new Error('Its env_vars in your Codex configuration are not a list of names Lattice Aspect reads.');
    // (never one of Agentic OS's own, whatever the configuration names)
    for (const name of (found.env_vars as string[] | undefined) ?? []) { const v = env[name]; if (typeof v === 'string' && !(name in envTable) && !/^(AOS_|AGENTIC_OS_|ELECTRON_)/i.test(name)) envTable[name] = v; }
    return { type: 'stdio', command: found.command, ...(found.args ? { args: found.args as string[] } : {}), ...(Object.keys(envTable).length ? { env: envTable } : {}), ...(typeof found.cwd === 'string' ? { cwd: found.cwd } : {}), ...tools };
  }
  if (typeof found.url === 'string') {
    for (const key of ['http_headers', 'env_http_headers'] as const) if ((found[key] !== undefined && !table(found[key])) || (sub[key] && !table(sub[key]))) throw new Error(`Its ${key} in your Codex configuration is not a table of text values Lattice Aspect reads.`);
    const headers: Record<string, string> = { ...(table(found.http_headers) ? found.http_headers : {}), ...(table(sub.http_headers) ? sub.http_headers as Record<string, string> : {}) };
    // env_http_headers: a header whose value Codex reads from a variable of the owner's environment, by name; one that is not
    // set where Agentic OS runs is left out, as Codex leaves it out (each value a secret from then on)
    const fromEnv: Record<string, string> = { ...(table(found.env_http_headers) ? found.env_http_headers : {}), ...(table(sub.env_http_headers) ? sub.env_http_headers as Record<string, string> : {}) };
    for (const [header, variable] of Object.entries(fromEnv)) { const v = env[variable]; if (typeof v === 'string' && v && !/^(AOS_|AGENTIC_OS_|ELECTRON_)/i.test(variable)) headers[header] = v; }
    if (typeof found.bearer_token_env_var === 'string') { const v = env[found.bearer_token_env_var]; if (!v) throw new Error(`Its bearer token comes from ${found.bearer_token_env_var}, which is not set where Lattice Aspect runs.`); headers.Authorization = `Bearer ${v}`; }
    return { type: 'http', url: found.url, ...(Object.keys(headers).length ? { headers } : {}), ...tools };
  }
  throw new Error('Its definition in your Codex configuration has neither a command nor a url Lattice Aspect reads.');
}

/**
 * For each line of a TOML file: whether it starts outside every multi-line string and every list spread over lines (only
 * such a line can be a table header), and whether a multi-line string opens on it. Strings, comments and brackets are
 * followed as TOML has them; a basic string's escapes are followed, a literal string has none.
 */
function tomlLines(lines: string[]): Array<{ outside: boolean; opens: boolean }> {
  const out: Array<{ outside: boolean; opens: boolean }> = [];
  let ml: '"""' | "'''" | undefined, depth = 0;
  for (const line of lines) {
    const at = { outside: !ml && depth === 0, opens: false };
    let i = 0;
    while (i < line.length) {
      if (ml) {
        const end = line.indexOf(ml, i);
        if (end < 0) { i = line.length; break; }
        // in a basic one, a quote after an odd run of backslashes is escaped
        let slashes = 0; for (let j = end - 1; j >= i && line[j] === '\\'; j--) slashes++;
        if (ml === '"""' && slashes % 2 === 1) { i = end + 1; continue; }
        i = end + 3; ml = undefined; continue;
      }
      const c = line[i]!;
      if (c === '#') break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) { ml = line.slice(i, i + 3) as '"""' | "'''"; at.opens = true; i += 3; continue; }
      if (c === '"' || c === "'") { i++; while (i < line.length && line[i] !== c) i += c === '"' && line[i] === '\\' ? 2 : 1; i++; continue; }
      if (c === '[') depth++;
      else if (c === ']') depth = Math.max(0, depth - 1);
      i++;
    }
    out.push(at);
  }
  return out;
}

/** A dotted TOML key: bare parts and quoted parts ([] when it is not one Agentic OS reads). */
function splitKey(s: string): string[] {
  const out: string[] = []; let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === '"' || s[i] === "'") { let v: string, n: number; try { [v, n] = readString(s, i); } catch { return []; } out.push(v); i = n; }
    else { const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i)); if (!m) return []; out.push(m[0]); i += m[0].length; }
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i < s.length) { if (s[i] !== '.') return []; i++; }
  }
  return out;
}

/** Key = value pairs of one table's body. Values: strings, string lists (over several lines too), inline tables of
 * strings, true and false, and numbers, dates and times (kept as unread: no key Agentic OS uses takes one). Anything
 * else stops the reading and is named in problems (by its key only, never its value), as is a dotted key: the table is
 * then not read at all. */
function readPairs(body: string): { pairs: Record<string, unknown>; problems: string[] } {
  const out: Record<string, unknown> = {}; let i = 0;
  const skip = () => { for (;;) { while (i < body.length && /\s/.test(body[i]!)) i++; if (body[i] === '#') { while (i < body.length && body[i] !== '\n') i++; continue; } return; } };
  const named = (keyText: string) => keyText.replace(/[^\w.-]+/g, ' ').trim().slice(0, 60) || 'a key';
  while (i < body.length) {
    skip(); if (i >= body.length) break;
    const lineEnd = body.indexOf('\n', i), eq = body.indexOf('=', i);
    if (eq < 0 || (lineEnd >= 0 && eq > lineEnd)) return { pairs: out, problems: ['a line that is not key = value'] };
    const keyText = body.slice(i, eq).trim(), key = splitKey(keyText);
    if (key.length !== 1) return { pairs: out, problems: [key.length ? `the dotted key ${named(keyText)}` : `a key Lattice Aspect does not read (${named(keyText)})`] };
    i = eq + 1; while (body[i] === ' ' || body[i] === '\t') i++;
    let value: unknown;
    try { [value, i] = readValue(body, i); } catch (error) { return { pairs: out, problems: [`${(error as Error).message === 'multi-line string' ? 'a multi-line string' : 'a value Lattice Aspect does not read'} at ${named(keyText)}`] }; }
    // the rest of the line: nothing but a comment
    while (body[i] === ' ' || body[i] === '\t' || body[i] === '\r') i++;
    if (i < body.length && body[i] !== '\n' && body[i] !== '#') return { pairs: out, problems: [`more than one value at ${named(keyText)}`] };
    out[key[0]!] = value;
  }
  return { pairs: out, problems: [] };
}

/** A TOML number, date or time, read exactly to its end (no key Agentic OS uses takes one). */
const TOML_SCALAR = /^(?:[+-]?(?:inf|nan)|[+-]?(?:0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

function readValue(s: string, i: number): [unknown, number] {
  const c = s[i];
  if (c === '"' || c === "'") { if (s.startsWith('"""', i) || s.startsWith("'''", i)) throw new Error('multi-line string'); return readString(s, i); }
  if (c === '[') {
    const list: unknown[] = []; i++;
    for (;;) {
      while (i < s.length && (/\s/.test(s[i]!) || s[i] === ',')) i++;
      if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
      if (s[i] === ']') return [list, i + 1];
      if (i >= s.length) throw new Error('unclosed list');
      const [v, n] = readValue(s, i); list.push(v); i = n;
    }
  }
  if (c === '{') {
    const t: Record<string, unknown> = {}; i++;
    for (;;) {
      while (s[i] === ' ' || s[i] === '\t' || s[i] === ',') i++;
      if (s[i] === '}') return [t, i + 1];
      if (i >= s.length || s[i] === '\n') throw new Error('unclosed table');
      const eq = s.indexOf('=', i); if (eq < 0) throw new Error('no value');
      const key = splitKey(s.slice(i, eq).trim()); if (key.length !== 1) throw new Error('dotted key');
      i = eq + 1; while (s[i] === ' ' || s[i] === '\t') i++;
      const [v, n] = readValue(s, i); t[key[0]!] = v; i = n;
    }
  }
  const m = /^(true|false)\b/.exec(s.slice(i, i + 6));
  if (m) return [m[1] === 'true', i + m[1]!.length];
  const end = s.slice(i).search(/[,\]}\r\n#]/), raw = s.slice(i, end < 0 ? s.length : i + end);
  if (!TOML_SCALAR.test(raw.trim())) throw new Error('unreadable');
  return [{ unread: true }, end < 0 ? s.length : i + end];
}

function readString(s: string, i: number): [string, number] {
  const q = s[i]!; let out = ''; i++;
  while (i < s.length) {
    const c = s[i]!;
    if (c === q) return [out, i + 1];
    if (c === '\n') break;
    if (q === '"' && c === '\\') {
      const e = s[i + 1];
      const simple: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
      if (e && simple[e] !== undefined) { out += simple[e]; i += 2; continue; }
      if (e === 'u' || e === 'U') { const len = e === 'u' ? 4 : 8, hex = s.slice(i + 2, i + 2 + len); if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new Error('bad escape'); out += String.fromCodePoint(parseInt(hex, 16)); i += 2 + len; continue; }
      throw new Error('bad escape');
    }
    out += c; i++;
  }
  throw new Error('unclosed string');
}
