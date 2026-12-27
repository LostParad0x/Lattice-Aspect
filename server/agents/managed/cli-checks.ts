import { spawn } from 'node:child_process';
import { coded } from '../../lib/http.js';
import { assertProcessScopeOpen, trackProcess } from '../../lib/process-scope.js';
import { endOwnedChild, spawnArgs, type ResolvedBinary } from '../../providers/common.js';

/**
 * What a managed CLI can do, read from its own help, in place of a version pin (the owner, 2026-11-11). Each adapter declares, next to the code that builds its command line, the flags,
 * the values of those flags and the sub-commands it passes (a CliContract), and which of them carry a restriction. Before
 * a turn the adapter reads the CLI's help pages (kept per binary and version, keyed like the version probe by the files of
 * the binary's chain and its environment, plus the version it reported) and checks the turn's own command line:
 * - an open agent (Trusted, as each adapter defines it) is never refused for it: an option its help does not list is said
 *   and the turn starts; all four CLIs reject a flag they do not take at their own start, naming it (measured 2026-11-11);
 * - a confined agent is refused, before anything starts and naming it, only when an option that carries one of its
 *   restrictions is missing; anything else missing is said and the turn starts.
 * Help that cannot be read refuses nothing: those options go unchecked for that turn and its card says so. Such a result is
 * kept a few minutes, not for the service's life, so it is read again later; one that read every page is kept until the
 * binary or its version changes. A version the app has not seen runs when what it uses is listed.
 *
 * Help text is read in the forms the four CLIs print (measured 2026-11-11 on this PC): agy's one line per flag on stderr
 * (Go's flag package underneath: it takes `-name` and `--name` alike), Grok's clap pages, and the commander pages of
 * cursor-agent and Claude Code. Review of 2026-11-11: Go's own `-name type` format, clap's `[aliases: ...]`, colour codes
 * and other "...Commands:" headings are read too; a value counts only when the option's own list of choices names it, and
 * an option counts only where it is defined, never in a description or an example.
 */
export interface CliContract {
  /** The help pages to read: '' is the program's own; a sub-command whose flags the adapter passes after it has its own. */
  pages: ReadonlyArray<{ name: string; args: readonly string[] }>;
  /** The flags the adapter passes, by the page that lists them. */
  flags: Readonly<Record<string, readonly string[]>>;
  /** Flags whose value must be among the choices the flag's own help lists, with every value the adapter passes. */
  values: Readonly<Record<string, readonly string[]>>;
  /** Flags that take a value: the next argument, or what follows `=`. */
  valued: readonly string[];
  /** Sub-commands the adapter runs, by the page that lists them. */
  subcommands: Readonly<Record<string, readonly string[]>>;
  /** Nothing after this argument is a flag (cursor-agent's `--`, after which the message comes). */
  endOfFlags?: string;
  /** The options that carry a restriction (needKey: `--sandbox`, or `--mode plan` for a value), with the restriction in a
   * few words. A confined agent's turn is refused when one it passes is missing from the help. */
  restricts?: Readonly<Record<string, string>>;
  /** Who passes each option (needKey), for Health to name the configurations a missing one affects. */
  usedBy?: Readonly<Record<string, string>>;
}

/** One thing a command line uses, as a help page would list it. */
export interface CliNeed { page: string; kind: 'flag' | 'value' | 'subcommand'; name: string; value?: string }

export interface ParsedHelp { flags: Map<string, string>; subcommands: Set<string> }
export interface HelpPage { name: string; read: boolean; reason?: string; parsed?: ParsedHelp }
/** The result of a binary's check of everything its adapter declares (review of 2026-11-11: three ways, never "passed" for
 * what was not read): passed, missing (its help lacks something), unchecked (a page or a value's choices could not be read). */
export type CheckResult = 'passed' | 'missing' | 'unchecked';
export interface CliChecks {
  version: string; checkedAt: string; pages: HelpPage[];
  result: CheckResult;
  /** What the contract declares that the help does not list. */
  missing: string[];
  /** Pages that could not be read, with the reason: their flags are not checked. */
  unread: string[];
  /** Values whose option lists no choices in the help, so they could not be checked. */
  unvalued: string[];
  /** Until when this result stands (ms since epoch): absent for a check that read every page, which stands until the
   * binary or its version changes; a few minutes for one that could not, so it is read again (review of 2026-11-11). */
  until?: number;
}
/** What one turn's command line met in the kept help. Refused turns throw instead. */
export interface TurnCheck {
  /** Options this turn passes that its help does not list, and that refuse nothing for this agent: said, and the turn runs. */
  notices: string[];
  /** Pages this turn's options are on that could not be read, with the reason. */
  unread: string[];
  /** Values this turn passes whose option lists no choices in the help. */
  unvalued: string[];
}

const OUTPUT_CAP = 256 * 1024;
/** How long a check that could not read every page stands before the help is read again. */
export const UNREAD_RETRY_MS = 5 * 60_000;
/** A help page that is a command wrapper's (.cmd or .bat not unwrapped): never started, as runCli refuses it. */
export const WRAPPER_NOT_STARTED = 'it is a command wrapper (.cmd or .bat) whose process tree Lattice Aspect cannot end at a time limit, so it was not started; point the setting at its executable or its npm entry';

// eslint-disable-next-line no-control-regex -- the escape sequences of a coloured help page are exactly what is removed
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const NAME = /^(-{1,2})([A-Za-z0-9][\w-]*)$/;
/** One name for a flag however it is spelled: Go's flag package prints `-mode` and takes `-mode` and `--mode` alike, so a
 * name of more than one letter is the same flag with one dash or two; `-p` stays a short flag. */
export const canonFlag = (name: string): string => { const m = NAME.exec(name); return m && m[2]!.length > 1 ? `--${m[2]}` : name; };
/** An argument's placeholder in an option's definition: <mode>, [chatId], MODE, <tools...>. */
const PLACEHOLDER = /^(<[^>]*>|\[[^\]]*\]|[A-Z][A-Z0-9_-]*(\.\.\.)?)$/;
/** The type word Go's flag package prints after a flag's name (`-mode string`). */
const GO_TYPE = /^(string|strings|int|int64|uint|uint64|float|float64|bool|duration|value)$/;

/**
 * The option names a line defines, or none when it is not an option's definition. A definition is the line's head (up to
 * its first run of two or more spaces) made only of option names and placeholders: `-p, --print`, `--allowedTools,
 * --allowed-tools <tools...>`, `--mode <mode>`, `-mode string`. A description that starts with a flag ("--tools default
 * keeps every tool") is not one.
 */
function definedNames(trimmed: string): string[] {
  const head = trimmed.split(/\s{2,}/)[0]!;
  const tokens = head.split(/\s+/).map(t => t.replace(/,$/, '')).filter(Boolean);
  const names: string[] = [];
  let typed = false;
  for (const tok of tokens) {
    const eq = /^(-{1,2}[A-Za-z0-9][\w-]*)=\S*$/.exec(tok);
    if (NAME.test(tok)) { if (typed) return []; names.push(canonFlag(tok)); continue; }
    if (eq) { names.push(canonFlag(eq[1]!)); continue; }
    if (!names.length) return [];
    if (PLACEHOLDER.test(tok)) continue;
    if (GO_TYPE.test(tok) && !typed) { typed = true; continue; }
    // Go's flag package prints a back-quoted word of the usage as the argument's name in place of its type (`-mode name` for
    // "`name` of the mode"): one lowercase word, the last of the head (second review of 2026-11-11)
    if (!typed && /^[a-z][\w-]*$/.test(tok) && tok === tokens[tokens.length - 1]) { typed = true; continue; }
    return [];
  }
  return names;
}

/** The names an entry's clap alias brackets add: `[aliases: --reasoning-effort]`, `[alias: --old]`. */
function aliasesIn(body: string): string[] {
  const out: string[] = [];
  for (const m of body.replace(/\s+/g, ' ').matchAll(/\[(?:visible )?alias(?:es)?: ([^\]]+)\]/gi)) for (const raw of m[1]!.split(',')) { const n = raw.trim(); if (NAME.test(n)) out.push(canonFlag(n)); }
  return out;
}

/** A top-level heading under which sub-commands are listed: "Commands:", "Available subcommands:", "Management Commands:". */
const COMMANDS = /^(?:[A-Za-z][A-Za-z -]*\s)?(?:sub)?commands:?$/i;
/** A top-level heading under which nothing defines an option. */
const EXAMPLES = /^(examples?|example usage)\b/i;

/**
 * The options a help page defines, each with the text of its own entry (where its choices are listed), and the
 * sub-commands it lists. An option is defined by a definition line (definedNames) at an indent of eight or less, never in a
 * description or under an Examples heading; entries continue on deeper lines.
 */
export function parseHelp(text: string): ParsedHelp {
  const flags = new Map<string, string>(), subcommands = new Set<string>();
  let open: { names: string[]; indent: number; lines: string[] } | undefined, section: 'options' | 'commands' | 'examples' = 'options';
  const close = () => {
    if (open) { const body = open.lines.join('\n'); for (const n of [...open.names, ...aliasesIn(body)]) flags.set(n, flags.has(n) ? `${flags.get(n)}\n${body}` : body); }
    open = undefined;
  };
  for (const raw of text.replace(ANSI, '').replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/\t/g, '    ');
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length, trimmed = line.trim();
    if (indent === 0) { close(); section = COMMANDS.test(trimmed) ? 'commands' : EXAMPLES.test(trimmed) ? 'examples' : 'options'; continue; }
    if (section === 'examples') continue;
    // an option line starts a new entry even when it is indented deeper than the one before (clap puts `-m, --model` at
    // two spaces and `--permission-mode` at six); descriptions are not definitions (definedNames), whatever their indent
    const names = indent <= 8 && trimmed.startsWith('-') ? definedNames(trimmed) : [];
    if (names.length) { close(); open = { names, indent, lines: [trimmed] }; continue; }
    if (open && indent > open.indent) { open.lines.push(trimmed); continue; }
    close();
    if (section === 'commands' && indent <= 8) for (const name of (/^([A-Za-z][\w-]*(?:\|[A-Za-z][\w-]*)*)/.exec(trimmed)?.[1] ?? '').split('|')) if (name) subcommands.add(name);
  }
  close();
  return { flags, subcommands };
}

const BARE = /^[A-Za-z0-9][\w-]*$/;
/**
 * The choices an option's own entry lists, or undefined when it lists none: clap's `[possible values: a, b]`, commander's
 * `(choices: "a", "b")`, otherwise every run of words joined by `|` ("text | json | stream-json", "(low|medium|high)") and every
 * parenthesised list of two or more single words ("(accept-edits, auto, plan)") it holds. Prose naming a value lists nothing.
 */
export function choicesOf(entry: string): string[] | undefined {
  const text = entry.replace(/\s+/g, ' ');
  const clap = /\[possible values: ([^\]]+)\]/i.exec(text);
  if (clap) return clap[1]!.split(',').map(s => s.trim()).filter(Boolean);
  const commander = /\(choices: ([^)]+)\)/i.exec(text);
  if (commander) return commander[1]!.split(',').map(s => s.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  // every list the entry holds, together (second review of 2026-11-11: a pipe expression in prose before the real list
  // does not hide it)
  const found: string[] = [];
  for (const m of text.matchAll(/(?:^|[\s(:])([A-Za-z0-9][\w-]*(?:\s*\|\s*[A-Za-z0-9][\w-]*)+)(?=$|[\s),.;])/g)) found.push(...m[1]!.split('|').map(s => s.trim()));
  for (const p of text.matchAll(/\(([^()]*)\)/g)) { const items = p[1]!.split(',').map(s => s.trim()); if (items.length >= 2 && items.every(i => BARE.test(i))) found.push(...items); }
  return found.length ? [...new Set(found)] : undefined;
}
/** Whether an option's entry lists a value among its choices: true, false, or undefined when it lists no choices. */
export const valueListed = (entry: string, value: string): boolean | undefined => { const c = choicesOf(entry); return c ? c.includes(value) : undefined; };

/** What a command line uses, page by page: its flags, the values of the flags whose choices are checked, its sub-commands. */
export function neededBy(args: readonly string[], c: CliContract): CliNeed[] {
  const out: CliNeed[] = [];
  let page = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (c.endOfFlags !== undefined && a === c.endOfFlags) break;
    if (a.startsWith('-') && a.length > 1) {
      const eq = a.indexOf('='), flag = canonFlag(eq > 0 ? a.slice(0, eq) : a);
      let value = eq > 0 ? a.slice(eq + 1) : undefined;
      if (value === undefined && c.valued.includes(flag) && i + 1 < args.length) value = args[++i];
      out.push({ page, kind: 'flag', name: flag });
      if (value !== undefined && c.values[flag]) out.push({ page, kind: 'value', name: flag, value });
      continue;
    }
    if ((c.subcommands[page] ?? []).includes(a)) { out.push({ page, kind: 'subcommand', name: a }); if (c.pages.some(p => p.name === a)) page = a; }
  }
  return out;
}

/** Everything a contract declares, as needs (the per-binary check). */
export function declared(c: CliContract): CliNeed[] {
  const out: CliNeed[] = [];
  for (const [page, flags] of Object.entries(c.flags)) for (const name of flags) { out.push({ page, kind: 'flag', name }); for (const value of c.values[name] ?? []) out.push({ page, kind: 'value', name, value }); }
  for (const [page, names] of Object.entries(c.subcommands)) for (const name of names) out.push({ page, kind: 'subcommand', name });
  return out;
}

/** A need as the contract's restricts and usedBy name it, and as a refusal or notice says it. */
export const needKey = (n: CliNeed): string => (n.kind === 'value' ? `${n.name} ${n.value}` : n.kind === 'subcommand' ? `the ${n.name} command` : n.name);
const parsedFor = (checks: Pick<CliChecks, 'pages'>, n: CliNeed) => checks.pages.find(p => p.name === n.page)?.parsed;
/** What of these needs the help does not list (a page not read checks nothing; a value is missing only when its option
 * lists choices without it). */
export function missingFrom(checks: Pick<CliChecks, 'pages'>, needs: readonly CliNeed[]): string[] {
  const out = new Set<string>();
  for (const n of needs) {
    const parsed = parsedFor(checks, n);
    if (!parsed) continue;
    if (n.kind === 'flag' && !parsed.flags.has(n.name)) out.add(needKey(n));
    else if (n.kind === 'value' && parsed.flags.has(n.name) && valueListed(parsed.flags.get(n.name)!, n.value!) === false) out.add(needKey(n));
    else if (n.kind === 'subcommand' && !parsed.subcommands.has(n.name)) out.add(needKey(n));
  }
  return [...out];
}
/** The values among these needs whose option lists no choices in the help, so they could not be checked. */
export function unvaluedFrom(checks: Pick<CliChecks, 'pages'>, needs: readonly CliNeed[]): string[] {
  const out = new Set<string>();
  for (const n of needs) { const parsed = parsedFor(checks, n); if (n.kind === 'value' && parsed?.flags.has(n.name) && valueListed(parsed.flags.get(n.name)!, n.value!) === undefined) out.add(needKey(n)); }
  return [...out];
}

/** The pages whose flags went unchecked for these needs, with the reason (a page not read). */
export function uncheckedFor(checks: Pick<CliChecks, 'pages'>, needs: readonly CliNeed[]): string[] {
  const pages = new Set(needs.map(n => n.page));
  return checks.pages.filter(p => pages.has(p.name) && !p.parsed).map(p => `${p.name ? `${p.name} --help` : '--help'}: ${p.reason ?? 'not read'}`);
}

/** The refusal for a confined agent's turn whose command line uses a restricting option the CLI does not list: what is
 * missing and what it keeps, never a version. */
export function refuseMissing(label: string, version: string, missing: ReadonlyArray<{ key: string; restricts: string }>): never {
  throw coded(`${label} ${version.slice(0, 60)} does not list ${missing.map(m => `${m.key} (${m.restricts})`).join('; ')}, which Lattice Aspect passes to keep this agent's restrictions, so this agent cannot run on it as configured. Nothing was sent.`, 'UNSUPPORTED');
}

/**
 * Checks a turn's command line against the kept help. open: the agent runs open (Trusted, as its adapter defines it), so
 * nothing here refuses it. Otherwise a missing option the contract marks as carrying a restriction refuses the turn (it
 * throws), and anything else missing is returned as a notice.
 */
export function checkCommandLine(label: string, checks: CliChecks, args: readonly string[], c: CliContract, open: boolean): TurnCheck {
  const needs = neededBy(args, c), missing = missingFrom(checks, needs);
  // a flag carries what its own entry in restricts says, or what the value this turn gives it carries (`--mode plan`
  // restricts a Review agent; `--mode accept-edits` an Edit agent does not)
  const restriction = (key: string): string | undefined => c.restricts?.[key] ?? needs.filter(n => n.kind === 'value' && n.name === key).map(n => c.restricts?.[needKey(n)]).find(Boolean);
  const refusing = open ? [] : missing.flatMap(key => { const restricts = restriction(key); return restricts ? [{ key, restricts }] : []; });
  if (refusing.length) refuseMissing(label, checks.version, refusing);
  return { notices: missing.filter(k => !refusing.some(r => r.key === k)), unread: uncheckedFor(checks, needs), unvalued: unvaluedFrom(checks, needs) };
}
/**
 * Whether the kept help lists an option an adapter passes only where the CLI has it (review of the every-tool package,
 * 2026-11-12: cursor-agent's --approve-mcps for a Trusted agent): true when that page was read and defines it, false when it
 * was read and does not, undefined when the page was not read or there is no kept help. Read from the help, never the
 * version, so an update that adds or drops the option is followed at its first turn.
 */
export function helpLists(checks: Pick<CliChecks, 'pages'> | undefined, page: string, flag: string): boolean | undefined {
  const parsed = checks?.pages.find(p => p.name === page)?.parsed;
  return parsed ? parsed.flags.has(canonFlag(flag)) : undefined;
}
/** Nothing was checked: the turn's own record when its help was not read at all (a binary with no kept help). */
export const NOTHING_CHECKED: TurnCheck = { notices: [], unread: [], unvalued: [] };

/** The three-way result a turn reports for its binary: what its whole contract met (missing first, then unchecked). */
export const reportedChecks = (checks: CliChecks | undefined): { result: CheckResult; missing?: string[]; unread?: string[] } =>
  !checks ? { result: 'unchecked', unread: ['its help was not read'] } : { result: checks.result, ...(checks.missing.length ? { missing: checks.missing } : {}), ...(checks.unread.length || checks.unvalued.length ? { unread: [...checks.unread, ...checks.unvalued.map(v => `${v}: its help lists no choices for it`)] } : {}) };

/**
 * What a turn's card says about its help (in amber), one sentence each: the options it passed though the help does not
 * list them, the pages that could not be read, and the values whose choices are not listed.
 */
export function helpUnchecked(label: string, version: string, t: TurnCheck): string[] {
  return [
    ...(t.unread.length ? [`options not checked against ${label} ${version}'s help (${t.unread.join('; ')})`] : []),
    ...(t.unvalued.length ? [`values not checked against ${label} ${version}'s help, which lists no choices for them: ${t.unvalued.join(', ')}`] : []),
  ];
}
export function helpNotices(label: string, version: string, t: TurnCheck): string[] {
  return t.notices.length ? [`${t.notices.join(', ')}: passed though ${label} ${version}'s help does not list ${t.notices.length === 1 ? 'it' : 'them'}; if it no longer takes ${t.notices.length === 1 ? 'it' : 'one'}, it stops at its own start, naming it`] : [];
}
/**
 * What a turn's card shows in amber (permissions.tsx RuntimeConfirmed), each kind in its own words (review of 2026-11-11:
 * "Not confirmed on <release>" was said of gaps that have nothing to do with the release): what was not measured on this
 * release, what the runtime did not report back, the options its help was not checked for, and the options it passed
 * though its help does not list them. unconfirmed: all of them in one list, for anything that reads one list.
 */
export interface TurnGaps { unmeasured?: { on: string; measuredOn: string[]; properties: string[] }; notReadBack?: string[]; helpUnchecked?: string[]; helpNotices?: string[] }
export function turnGaps(g: TurnGaps): TurnGaps & { unconfirmed?: string[] } {
  const all = [...(g.unmeasured?.properties ?? []), ...(g.notReadBack ?? []), ...(g.helpUnchecked ?? []), ...(g.helpNotices ?? [])];
  return {
    ...(g.unmeasured?.properties.length ? { unmeasured: g.unmeasured } : {}), ...(g.notReadBack?.length ? { notReadBack: g.notReadBack } : {}),
    ...(g.helpUnchecked?.length ? { helpUnchecked: g.helpUnchecked } : {}), ...(g.helpNotices?.length ? { helpNotices: g.helpNotices } : {}),
    ...(all.length ? { unconfirmed: all } : {}),
  };
}
/** The limitation lines a turn's effective policy carries for its help (the same facts as its card). */
export function helpLines(label: string, version: string, t: TurnCheck): string[] {
  return [...helpUnchecked(label, version, t), ...helpNotices(label, version, t)].map(s => `${s.charAt(0).toUpperCase()}${s.slice(1)}.`);
}

/**
 * The options of this turn that a runtime's own error line names, so a failure before input can name the one it refused
 * (clap's "unexpected argument '--x' found", Go's "flag provided but not defined: -x", commander's "unknown option '--x'").
 * Only this turn's own options are taken from the line, never its other words: a runtime's stderr can hold secrets, so it
 * is never kept (json-rpc.ts).
 */
export function refusedOptions(line: string, args: readonly string[]): string[] {
  if (!/error|not defined|unknown|unexpected|unrecognized|invalid/i.test(line)) return [];
  const ours = new Set(args.filter(a => a.startsWith('-')).map(a => canonFlag(a.split('=')[0]!)));
  const out = new Set<string>();
  for (const m of line.replace(ANSI, '').matchAll(/(?<![\w-])(-{1,2}[A-Za-z0-9][\w-]*)/g)) { const f = canonFlag(m[1]!); if (ours.has(f)) out.add(f); }
  return [...out];
}

/** The first line a CLI printed for --version, trimmed and bounded; undefined when it printed nothing. */
export function versionLine(stdout: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const line = (stdout ?? '').replace(ANSI, '').replace(/\r/g, '').split('\n').map(l => l.replace(/[\u0000-\u001f\u007f]/g, '').trim()).find(Boolean);
  return line ? line.slice(0, 80) : undefined;
}

/** A turn cannot run on a CLI that says nothing for --version: there is nothing to record, check against or show. reason:
 * why nothing was asked (version-probe.ts), when nothing was. */
export function requireVersion(label: string, version: string | undefined, printed: string | undefined, reason?: string): string {
  if (!version) throw coded(reason ? `${label} could not be asked its version: ${reason}. Nothing was sent.` : `${label} did not report a version${printed?.trim() ? ` (it printed "${printed.trim().slice(0, 40)}")` : ''}, so it could not be checked. Nothing was sent.`, 'UNAVAILABLE');
  return version;
}

/** Whether properties measured on some versions hold on this one: the ones not measured on it, or none. */
export function unmeasured(version: string, measuredOn: readonly string[], properties: readonly string[]): string[] {
  return measuredOn.includes(version) ? [] : [...properties];
}
/** What a turn's policy carries for properties not measured on its release (the card says it in these words). */
export const unmeasuredOn = (version: string, measuredOn: readonly string[], properties: readonly string[]): { on: string; measuredOn: string[]; properties: string[] } | undefined =>
  properties.length ? { on: version, measuredOn: [...measuredOn], properties: [...properties] } : undefined;
/** The limitation line for properties not measured on this release (review of 2026-11-11: said only of the release). */
export function unconfirmedLine(label: string, version: string, measuredOn: readonly string[], properties: readonly string[]): string[] {
  return properties.length ? [`Not measured on ${label} ${version} (these were measured on ${measuredOn.join(' and ')}): ${properties.join('; ')}. It runs; what it reports back each turn is still checked.`] : [];
}

// ---------------------------------------------------------------- reading the help, kept per binary and version

const kept = new Map<string, CliChecks>();
const running = new Map<string, Promise<CliChecks>>();

/** The key for this binary's help at this version: the version probe's key (its files, their sizes and times, the
 * environment) and the version it reported. Undefined when the binary's files could not be read (never kept). */
export const checksKey = (probe: string | undefined, version: string): string | undefined => (probe === undefined ? undefined : JSON.stringify([probe, version]));

/** The kept checks for this key, if any and still standing (synchronous: a turn start decides with them at once). */
export function cachedChecks(key: string | undefined, now = Date.now()): CliChecks | undefined {
  const have = key === undefined ? undefined : kept.get(key);
  if (have?.until !== undefined && now >= have.until) { kept.delete(key!); return undefined; }
  return have;
}

/** The three-way result of a binary's whole check. */
const resultOf = (missing: readonly string[], unread: readonly string[], unvalued: readonly string[]): CheckResult => (missing.length ? 'missing' : unread.length || unvalued.length ? 'unchecked' : 'passed');

/**
 * Reads every help page of the contract (one process at a time, each under timeoutMs). Never rejects; one run per key at a
 * time. A result that read every page stands until the binary or its version changes; one that could not (no answer in
 * time, nothing usable printed, a start failure) stands UNREAD_RETRY_MS, so the next turns reuse it (the turn's preflight
 * and its start read it once between them) and it is read again after that.
 */
export function probeChecks(key: string | undefined, bin: ResolvedBinary, env: NodeJS.ProcessEnv, c: CliContract, version: string, timeoutMs: number): Promise<CliChecks> {
  const have = cachedChecks(key);
  if (have) return Promise.resolve(have);
  const shared = key === undefined ? undefined : running.get(key);
  if (shared) return shared;
  const work = (async () => {
    const pages: HelpPage[] = [];
    for (const p of c.pages) {
      if (bin.needsShell) { pages.push({ name: p.name, read: false, reason: WRAPPER_NOT_STARTED }); continue; }
      const r = await readHelp(bin, env, p.args, timeoutMs);
      if (!r.text.trim()) { pages.push({ name: p.name, read: false, reason: r.ended ? `it printed nothing (exit ${r.code ?? 'unknown'})` : r.started ? `no answer within ${Math.round(timeoutMs / 1000)} s` : 'it could not be started' }); continue; }
      const parsed = parseHelp(r.text);
      pages.push(parsed.flags.size ? { name: p.name, read: true, parsed } : { name: p.name, read: false, reason: 'no option was found in what it printed' });
    }
    const all = declared(c), probe = { pages };
    const missing = missingFrom(probe, all), unvalued = unvaluedFrom(probe, all);
    const unread = pages.filter(p => !p.parsed).map(p => `${p.name ? `${p.name} --help` : '--help'}: ${p.reason}`);
    const checks: CliChecks = { version, checkedAt: new Date().toISOString(), pages, result: resultOf(missing, unread, unvalued), missing, unread, unvalued, ...(unread.length ? { until: Date.now() + UNREAD_RETRY_MS } : {}) };
    if (key !== undefined) kept.set(key, checks);
    return checks;
  })().finally(() => { if (key !== undefined) running.delete(key); });
  if (key !== undefined) running.set(key, work);
  return work;
}

/** One help page: stdout and stderr together (agy prints its help on stderr), any exit code, bounded in time and size. A
 * command wrapper is never started here (probeChecks). */
function readHelp(bin: ResolvedBinary, env: NodeJS.ProcessEnv, args: readonly string[], timeoutMs: number): Promise<{ text: string; ended: boolean; started: boolean; code: number | null }> {
  return new Promise((resolve) => {
    let text = '', settled = false, started = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (ended: boolean, code: number | null) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ text, ended, started, code }); };
    try {
      assertProcessScopeOpen();
      const sp = spawnArgs(bin, [...args]);
      const child = spawn(sp.file, sp.argv, { env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      started = true;
      trackProcess(child, () => endOwnedChild(child));
      child.stdin.on('error', () => undefined);
      child.stdin.end();
      timer = setTimeout(() => { try { endOwnedChild(child); } catch { /* the process scope still holds it */ } child.stdout.destroy(); child.stderr.destroy(); settle(false, null); }, timeoutMs);
      const take = (d: string) => { if (text.length < OUTPUT_CAP) text = (text + d).slice(0, OUTPUT_CAP); };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', take); child.stderr.on('data', take);
      child.on('error', () => settle(false, null));
      child.on('close', (code) => settle(true, code));
    } catch {
      settle(false, null);
    }
  });
}

/** For tests: forget every kept help. */
export function forgetCliChecks(): void {
  kept.clear();
}
