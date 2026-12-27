import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../../lib/http.js';
import { runtimeLabel } from '../../../shared/identity.js';
import { nebulaGrantRules, type AgentToolGrant } from '../../../shared/tools.js';

/**
 * Nebula's permission rules (the owner, 2026-10-25, option 1). `agy` reads only its real settings file
 * (~/.gemini/antigravity-cli/settings.json: a redirected HOME is ignored, measured), so per-run rules were impossible then.
 * Agentic OS adds these deny rules to his own file when he asks it to; they then apply to his own `agy` use as well.
 * Deny beats ask and allow in agy ("Deny > Ask > Allow"), so an allow rule he adds later cannot undo them. Before every
 * Project Restricted turn the adapter reads the file again and refuses to start while any rule is missing or a setting
 * widens access.
 *
 * agy 1.5.3 (2026-11-08) has `--settings`, a JSON object of settings.json keys for one session only. Measured from agy's
 * own startup log on the owner’s PC ("CLI settings initialized: permissions=..."), without sending a message: a `permissions.deny`
 * list given there replaces the file's list (an empty list gave Deny:[]), while a `permissions.allow` list merges beside
 * the file's deny list. Standard Local (nebulaSessionSettings) uses that to lift the four rules above for its own turns and
 * keep every other rule of his; the file is never changed for it.
 */
export const NEBULA_DENY = ['command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] as const;
/** Global presets that keep headless refusals in place: anything needing approval is soft-denied without a person. */
const SAFE_TOOL_PERMISSION = new Set(['', 'request-review', 'strict']);
const SAFE_MODES = new Set(['request-review', 'strict']);

export interface AntigravityPaths { settings: string; customization: string }
export function antigravityPaths(home = os.homedir()): AntigravityPaths {
  return { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
}

/** file: the settings file that was read, so a message can name it. */
export interface RulesState { ok: boolean; missing: string[]; problems: string[]; file?: string }

function readSettings(file: string): Record<string, unknown> {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  const value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw coded('Its settings file is not a JSON object.', 'UNSUPPORTED');
  return value as Record<string, unknown>;
}

/** Whether Nebula may run with the owner’s settings as they are now. Never writes. */
export function nebulaRules(paths: AntigravityPaths = antigravityPaths()): RulesState {
  let settings: Record<string, unknown>;
  try { settings = readSettings(paths.settings); }
  catch (error) { return { ok: false, missing: [...NEBULA_DENY], problems: [`Its settings file could not be read: ${(error as Error).message}`], file: paths.settings }; }
  const deny = (settings.permissions as { deny?: unknown } | undefined)?.deny;
  const listed = Array.isArray(deny) ? deny.filter((r): r is string => typeof r === 'string').map(r => r.replace(/\s+/g, '')) : [];
  const missing = NEBULA_DENY.filter(r => !listed.includes(r));
  const problems: string[] = [];
  if (settings.allowNonWorkspaceAccess === true) problems.push('allowNonWorkspaceAccess is on, so it could read and edit outside its folder.');
  if (!SAFE_TOOL_PERMISSION.has(typeof settings.toolPermission === 'string' ? settings.toolPermission : '')) problems.push(`toolPermission is "${String(settings.toolPermission)}", which lets tools run without review.`);
  for (const file of [path.join(paths.customization, 'hooks.json')]) if (fs.existsSync(file)) problems.push(`${file} exists: hooks run commands outside these rules.`);
  try { if (fs.readdirSync(path.join(paths.customization, 'plugins')).length) problems.push('Plugins are installed: they can add hooks and MCP servers.'); } catch { /* no plugins folder */ }
  return { ok: !missing.length && !problems.length, missing, problems, file: paths.settings };
}

/** Project hooks between the folder and its drive root run commands outside the rules too (agy reads every .agents/).
 * A `.agents/plugins` folder counts only when a plugin is in it: `marketplace.json` alone is a catalog of plugins that
 * could be installed, not one that is (the owner’s `~/.agents/plugins` holds only that, and it refused Nebula's first real
 * turn from a scratch folder under his profile, 2026-11-04). */
export function projectHooks(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const hooks = path.join(dir, '.agents', 'hooks.json');
    if (fs.existsSync(hooks)) return hooks;
    const plugins = path.join(dir, '.agents', 'plugins');
    try { if (fs.readdirSync(plugins).some(name => name.toLowerCase() !== 'marketplace.json')) return plugins; } catch { /* no plugins folder */ }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** The headless permission mode agy reported in its init event keeps refusals in place. */
export const safePermissionMode = (mode: unknown): boolean => typeof mode === 'string' && SAFE_MODES.has(mode);
/** The mode agy reports under --dangerously-skip-permissions (measured 2026-11-08): Standard Local Trusted expects it. */
export const PROCEED_MODE = 'always-proceed';

/** Standard Local's per-session settings (the JSON for agy's --settings; the file itself is never written): the file's deny
 * list without the four rules Agentic OS added (lifted) and with every other rule of his kept, plus the agent's own tool
 * choices (shared/tools.ts NEBULA_GRANTS: allow when ticked, deny when not) and its MCP servers (a named server's tools
 * allowed as mcp(name/*); the other servers in his file denied by name, or mcp(*) when none is named). A file that cannot
 * be read stops the turn (it would stop agy too). */
export interface SessionSettings { kept: string[]; lifted: string[]; allow: string[]; deny: string[]; slash: boolean; mcpAllowed: string[]; mcpDenied: string[]; readOnly: string[]; settings: string; file: string }
/** readOnly (2026-11-10): the agent's read-only locations, each denied to agy's edits for the session (readOnlyDenyRule).
 * mcpRead (upgrade plan 4b.5): the servers held to reading, each with the tools the owner marked as reading: those are
 * allowed by name (mcp(server/tool)), nothing else of the server is allowed, so its other tools ask, which headless mode
 * refuses (Trusted is never paired with it: shared/access.ts mcpReadProblem). With none marked it is denied like a server
 * not named, so it does not ask at all. A turn is refused (allowReachesBeyond) while an allow rule in the owner's own file
 * reaches one of its other tools, since that list stays in force beside the session's. */
export function nebulaSessionSettings(paths: AntigravityPaths = antigravityPaths(), choice: { grants?: AgentToolGrant[]; mcp?: string[]; mcpRead?: Record<string, string[]>; knownServers?: string[]; readOnly?: string[] } = {}): SessionSettings {
  const settings = readSettings(paths.settings);
  const deny = (settings.permissions as { deny?: unknown } | undefined)?.deny;
  const listed = Array.isArray(deny) ? deny.filter((r): r is string => typeof r === 'string') : [];
  const ours = new Set<string>(NEBULA_DENY);
  const lifted = listed.filter(r => ours.has(r.replace(/\s+/g, ''))), kept = listed.filter(r => !ours.has(r.replace(/\s+/g, '')));
  const rules = nebulaGrantRules(choice.grants);
  const named = choice.mcp ?? [], held = Object.entries(choice.mcpRead ?? {}).filter(([n]) => !named.includes(n)), reading = held.filter(([, tools]) => tools.length).map(([n]) => n);
  // a server held to reading with tools marked is allowed only those by name, and nothing denies its others (agy's Deny
  // beats Allow, so its other tools cannot be denied while some are allowed): they ask, which headless mode refuses. But a
  // session's allow list merges beside the file's (measured 2026-11-08, above), so an allow rule of the owner's own that
  // reaches one of its other tools would let it run. Such a turn is refused, naming the rule (review of 4b.5)
  const ownAllow = (settings.permissions as { allow?: unknown } | undefined)?.allow;
  const allowed = Array.isArray(ownAllow) ? ownAllow.filter((r): r is string => typeof r === 'string') : [];
  for (const [server, tools] of held.filter(([, t]) => t.length)) {
    const rule = allowed.find(r => allowReachesBeyond(r, server, tools));
    if (rule) throw coded(`Your agy settings allow ${rule}, which lets ${server}'s other tools run, so ${runtimeLabel('antigravity')} cannot hold ${server} to reading: remove that rule from ${paths.settings}, or choose Read and act or Off for ${server}.`, 'FORBIDDEN');
  }
  const mcpAllowed = [...named.map(n => `mcp(${n}/*)`), ...held.flatMap(([n, tools]) => tools.map(t => `mcp(${n}/${t})`))];
  const mcpDenied = named.length || reading.length ? (choice.knownServers ?? []).filter(n => !named.includes(n) && !reading.includes(n)).map(n => `mcp(${n}/*)`) : ['mcp(*)'];
  const readOnly = (choice.readOnly ?? []).map(readOnlyDenyRule);
  const allow = [...rules.allow, ...mcpAllowed], denyAll = [...kept, ...rules.deny, ...mcpDenied, ...readOnly];
  return { kept, lifted, allow, deny: denyAll, slash: rules.slash, mcpAllowed, mcpDenied, readOnly, settings: JSON.stringify({ permissions: { deny: denyAll, ...(allow.length ? { allow } : {}) } }), file: paths.settings };
}

/**
 * Project Restricted's rules for a turn handed Agentic OS's own tools (2026-11-20, the owner: "I want Cursor and Gemini to have ALL
 * of there tools that we can give them inside of the Agentic OS"): exactly the rules of the settings file, with one change
 * and nothing wider. agy's mcp(*) would deny the bridge too (Deny > Ask > Allow), so for this session only (--settings, whose
 * deny list replaces the file's: measured at agy startup on 1.5.3 and again on 1.5.13, 2026-11-20) mcp(*) becomes a deny by
 * name for every server of the owner's agy file, the bridge alone is allowed (mcp(<bridge>/*)), and every other rule of the
 * file stays, command(*), read_url(*) and execute_url(*) among them. Agy's edits under each folder in `readOnly` are denied
 * too (readOnlyDenyRule: the bridge's own folder and the .agents folder of its work folder, so it cannot add a server there
 * mid-turn). The file itself is never written, allowNonWorkspaceAccess and toolPermission are read from it as before (the
 * rules are checked again before input), and --sandbox and the role's mode are unchanged.
 */
export function nebulaRestrictedSettings(paths: AntigravityPaths, choice: { bridge?: string; knownServers?: string[]; readOnly?: string[]; protectedFolders?: string[] }): SessionSettings {
  const settings = readSettings(paths.settings);
  const listed = (settings.permissions as { deny?: unknown } | undefined)?.deny;
  const deny = Array.isArray(listed) ? listed.filter((r): r is string => typeof r === 'string') : [];
  const keep = (rule: string) => !choice.bridge || rule.replace(/\s+/g, '') !== 'mcp(*)';
  const kept = deny.filter(keep);
  const mcpAllowed = choice.bridge ? [`mcp(${choice.bridge}/*)`] : [], mcpDenied = choice.bridge ? (choice.knownServers ?? []).filter(n => n !== choice.bridge).map(n => `mcp(${n}/*)`) : [];
  const readOnly = (choice.readOnly ?? []).map(readOnlyDenyRule);
  // Agy matches file rules recursively for a directory and normalizes Windows path separators.
  const blocked = (choice.protectedFolders ?? []).flatMap(folder => {
    const name = folder.replace(/\\/g, '/').replace(/\/+$/, '');
    return [`read_file(${name})`, `write_file(${name})`];
  });
  const denyAll = [...new Set([...kept, ...NEBULA_DENY.filter(keep), ...mcpDenied, ...readOnly, ...blocked])];
  return { kept, lifted: [], slash: false, allow: mcpAllowed, deny: denyAll, mcpAllowed, mcpDenied, readOnly, settings: JSON.stringify({ permissions: { deny: denyAll, ...(mcpAllowed.length ? { allow: mcpAllowed } : {}) } }), file: paths.settings };
}

/** What is left of a rule's pattern after it has matched `prefix`, for each way it can (a * matching any characters, / among
 * them; ? any one character; letters in either case): the widest reading of agy's patterns, since how agy reads them in an
 * allow rule is not measured. Empty when the pattern cannot start that way. */
function globRemainders(pattern: string, prefix: string): string[] {
  const close = (states: Set<number>) => { for (const i of [...states]) for (let j = i; pattern[j] === '*'; j++) states.add(j + 1); return states; };
  let states = close(new Set([0]));
  for (const c of prefix.toLowerCase()) {
    const next = new Set<number>();
    for (const i of states) { const p = pattern[i]; if (p === undefined) continue; if (p === '*') next.add(i); else if (p === '?' || p.toLowerCase() === c) next.add(i + 1); }
    states = close(next);
    if (!states.size) return [];
  }
  return [...states].map(i => pattern.slice(i));
}

/**
 * Whether one of the owner's agy allow rules (`kind(argument)`, as `mcp(server/tool)`) reaches a tool of `server` other than
 * those marked as reading (4b.5): mcp(*), mcp(server/*), a rule naming one of its tools not marked, the server alone, or
 * any other wildcard that can name it. Read the widest way, so a rule that might reach is counted as reaching.
 */
export function allowReachesBeyond(rule: string, server: string, marked: readonly string[]): boolean {
  const r = rule.replace(/\s+/g, ''), m = /^([^()]*)\((.*)\)$/.exec(r);
  // a kind with no argument, "mcp" or "*", is read as every tool of it
  if (!m) return globRemainders(r, 'mcp').some(rest => rest === '' || /^\*+$/.test(rest));
  if (!globRemainders(m[1]!, 'mcp').some(rest => rest === '' || /^\*+$/.test(rest))) return false;
  const arg = m[2]!;
  // the tool names it can match after "<server>/": a wildcard left reaches names beyond the marked ones, and so does a name
  // not marked
  if (globRemainders(arg, `${server}/`).some(rest => /[*?]/.test(rest) || (rest !== '' && !marked.includes(rest)))) return true;
  // the server named alone, mcp(github), is read as all of it
  return globRemainders(arg, server).some(rest => rest === '' || /^\*+$/.test(rest));
}

/** The per-session rule that denies agy's edits under a read-only location (2026-11-10), in the folder form agy parsed at
 * startup (write_file(<folder>/), measured 2026-11-08 with a relative folder). Whether it takes an absolute folder and
 * covers agy's replace and sed_file edits is not measured: every place that shows it says so. */
export const readOnlyDenyRule = (folder: string): string => `write_file(${folder.replace(/\\/g, '/').replace(/\/+$/, '')}/)`;

/**
 * Adds the missing deny rules to the owner’s settings file (only when he asks: the button beside the reason in New agent, or in
 * System › Runtimes, wave 5 P3), keeping every other
 * setting and rule as it was, with a copy of the file as it stood beside it. Returns the state afterwards.
 */
export function addNebulaRules(paths: AntigravityPaths = antigravityPaths()): RulesState {
  const settings = readSettings(paths.settings);
  const permissions = settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions) ? settings.permissions as Record<string, unknown> : {};
  if (permissions.deny !== undefined && !Array.isArray(permissions.deny)) throw coded('Its permissions.deny is not a list; nothing was changed.', 'UNSUPPORTED');
  const deny = [...((permissions.deny as unknown[] | undefined) ?? [])];
  const added = NEBULA_DENY.filter(r => !deny.some(x => typeof x === 'string' && x.replace(/\s+/g, '') === r));
  if (added.length) {
    if (fs.existsSync(paths.settings)) fs.copyFileSync(paths.settings, `${paths.settings}.before-agentic-os.bak`);
    const next = { ...settings, permissions: { ...permissions, deny: [...deny, ...added] } };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true });
    const tmp = `${paths.settings}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, paths.settings);
  }
  return nebulaRules(paths);
}

/** Why Nebula cannot run, naming the settings file and where the button that adds the rules is (2026-11-05: the message
 * pointed at a System › Runtimes that did not exist until wave 5 P3 built it). */
export function rulesReason(state: RulesState): string {
  const file = state.file ?? antigravityPaths().settings;
  const parts = [...(state.missing.length ? [`Its deny rules (${state.missing.join(', ')}) are missing from your agy settings file, ${file}. Add them with the button beside this message in New agent, or in System › AI tools.`] : []), ...state.problems];
  return `${runtimeLabel('antigravity')} cannot run: ${parts.join(' ')} Nothing was sent.`;
}
