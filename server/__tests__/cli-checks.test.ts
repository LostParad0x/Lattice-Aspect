import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { cachedChecks, canonFlag, checkCommandLine, checksKey, choicesOf, declared, forgetCliChecks, helpLines, missingFrom, neededBy, parseHelp, probeChecks, refusedOptions, reportedChecks, requireVersion, turnGaps, unconfirmedLine, uncheckedFor, unmeasured, unvaluedFrom, UNREAD_RETRY_MS, valueListed, versionLine, WRAPPER_NOT_STARTED, type CliChecks, type CliContract } from '../agents/managed/cli-checks.js';
import { AGY_CONTRACT } from '../agents/managed/antigravity.js';
import { GROK_CONTRACT } from '../agents/managed/grok.js';
import { AGY_HELP, CLAUDE_HELP, CURSOR_HELP, GROK_AGENT_HELP, GROK_HELP, withoutOption } from './fixtures/cli-help.js';
import { tmpDir } from './helpers.js';

/**
 * Reading what a CLI can do from its own help (2026-11-11, cli-checks.ts), in the layouts the four CLIs print: agy's one
 * line per flag, Grok's clap pages (options at two and at six spaces), the commander pages of cursor-agent and Claude Code
 * (entries that continue on deeper lines). The real pages were checked the same day by a script against the adapters'
 * contracts (scratchpad, not in the repository); these use the stand-ins' pages (fixtures/cli-help.ts). Review of the same
 * day: help-format changes that must not refuse every turn, and prose that must not pass for a listed value or option.
 */
beforeEach(() => { forgetCliChecks(); });

describe('parseHelp', () => {
  it('reads agy\'s one-line entries and its sub-commands', () => {
    const p = parseHelp(AGY_HELP);
    expect([...p.flags.keys()]).toEqual(expect.arrayContaining(['--add-dir', '--mode', '--settings', '--sandbox', '-p', '--print', '--print-timeout']));
    expect(p.flags.get('--mode')).toMatch(/accept-edits, auto, plan/);
    expect([...p.subcommands]).toEqual(['acp', 'models']);
  });

  it('reads clap pages where options sit at two and at six spaces, with the description on the next line', () => {
    const p = parseHelp(GROK_HELP);
    expect([...p.flags.keys()].sort()).toEqual(['--deny', '--disable-web-search', '--help', '--model', '--permission-mode', '--sandbox', '-h', '-m'].sort());
    expect(p.flags.get('--permission-mode')).toMatch(/possible values: default, acceptEdits/);
    expect([...p.subcommands]).toEqual(['agent', 'models']);
    expect([...parseHelp(GROK_AGENT_HELP).subcommands]).toEqual(['stdio', 'headless']);
  });

  it('reads commander pages: two names on one line, entries continued on deeper lines, a|b sub-commands', () => {
    const c = parseHelp(CURSOR_HELP);
    expect(c.flags.get('--output-format')).toMatch(/json \| stream-json/);
    expect(c.flags.get('--sandbox')).toMatch(/"disabled"/);
    expect(c.flags.has('-p') && c.flags.has('--print')).toBe(true);
    expect([...c.subcommands]).toEqual(['models', 'status', 'whoami']);
    const claude = parseHelp(CLAUDE_HELP);
    expect(claude.flags.has('--disallowedTools') && claude.flags.has('--disallowed-tools')).toBe(true);
    expect(claude.flags.get('--permission-mode')).toMatch(/"manual"/);
  });

  it('counts an option only where an entry starts with it, never where another one\'s description names it', () => {
    const p = parseHelp(['Options:', '  --plan                Shorthand for --mode=plan.', '                        See also --mode and --force.', '  --keep                Keep it'].join('\n'));
    expect([...p.flags.keys()]).toEqual(['--plan', '--keep']);
  });

  // review of 2026-11-11 (F4): a change in how a CLI prints its help must not refuse every turn
  it('reads Go\'s own flag format (one dash, a type word, the description below) as the flags agy takes with two dashes', () => {
    const go = ['Usage of agy.exe:', '  -mode string', '    \tSet the agent execution mode for this session (accept-edits, auto, plan)', '  -sandbox', '    \tRun in a sandbox with terminal restrictions enabled', '  -output-format string', '    \tOutput format (text, json, stream-json)', '  -p\tShort alias for --print'].join('\n');
    const p = parseHelp(go);
    expect([...p.flags.keys()].sort()).toEqual(['--mode', '--output-format', '--sandbox', '-p'].sort());
    const pages = [{ name: '', read: true, parsed: p }];
    expect(missingFrom({ pages }, neededBy(['--output-format=stream-json', '--sandbox', '--mode=plan'], AGY_CONTRACT))).toEqual([]);
    expect(canonFlag('-mode')).toBe('--mode'); expect(canonFlag('-p')).toBe('-p'); expect(canonFlag('--mode')).toBe('--mode');
  });

  it('takes clap\'s alias brackets as names of the same option, colour codes away, and any "...Commands:" heading', () => {
    const clap = parseHelp(['Options:', '      --effort <EFFORT>', '          Reasoning effort [aliases: --reasoning-effort]', '      --no-leader', '          Start a new agent'].join('\n'));
    expect(clap.flags.has('--reasoning-effort') && clap.flags.has('--effort')).toBe(true);
    const ansi = parseHelp(['Options:', '  \x1b[1m-p, --print\x1b[22m   Print', '  \x1b[1m--mode <mode>\x1b[22m   (choices: "plan", "ask")'].join('\n'));
    expect([...ansi.flags.keys()]).toEqual(['-p', '--print', '--mode']);
    expect([...parseHelp(['Usage of agy.exe:', '  --mode   (accept-edits, plan)', '', 'Management Commands:', '  models   List models'].join('\n')).subcommands]).toEqual(['models']);
  });

  it('never takes a flag from an Examples section or from a description line, whatever its indent (F5)', () => {
    const example = parseHelp(['Usage of agy.exe:', '  --mode   Set the mode (accept-edits, plan)', '', 'Examples:', '  --sandbox -p "hello"   run sandboxed'].join('\n'));
    expect(example.flags.has('--sandbox')).toBe(false);
    const wrapped = parseHelp(['Options:', '  --allowedTools, --allowed-tools <tools...>', '      --tools default keeps every tool (see below)', '  --verbose   x'].join('\n'));
    expect(wrapped.flags.has('--tools')).toBe(false);
    expect(wrapped.flags.get('--allowedTools')).toMatch(/--tools default keeps/);
  });

  it('a value counts only when the option lists it among its choices: never in its prose, and "default" in a default proves nothing (F5)', () => {
    expect(choicesOf('Output format: text |\n json | stream-json (default: "text")')).toEqual(['text', 'json', 'stream-json']);
    expect(choicesOf('Start in the given mode. plan: read-only (no edits). (choices: "ask")')).toEqual(['ask']);
    expect(choicesOf('Permission mode [possible values: default, acceptEdits, plan]')).toEqual(['default', 'acceptEdits', 'plan']);
    expect(choicesOf('Set the agent execution mode for this session (accept-edits, auto, plan)')).toEqual(['accept-edits', 'auto', 'plan']);
    expect(choicesOf('Reasoning effort (low|medium|high|xhigh|max)')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(choicesOf('Model to use (e.g., gpt-5, sonnet-4-thinking). (default: "auto")')).toBeUndefined();
    expect(valueListed('Start in the given mode. plan: read-only. (choices: "ask")', 'plan')).toBe(false);
    expect(valueListed('Who answers prompts: "host" or "none" (default: "host")', 'host')).toBeUndefined();
    expect(valueListed('(choices: "planned")', 'plan')).toBe(false);
    // a value with no list to check against is unchecked, not missing
    const pages = [{ name: '', read: true, parsed: parseHelp(['Options:', '  --mode <m>   Its mode', '  -p   print', '  --output-format <f>   text | json | stream-json', '  --trust   x', '  --workspace <w>   x'].join('\n')) }];
    const needs = neededBy(['-p', '--output-format', 'stream-json', '--trust', '--workspace', 'w', '--mode', 'plan', '--', 'hi'], { pages: [], flags: { '': ['-p', '--trust', '--workspace', '--mode', '--output-format'] }, values: { '--output-format': ['stream-json'], '--mode': ['plan'] }, valued: ['--output-format', '--mode', '--workspace'], subcommands: {}, endOfFlags: '--' });
    expect(missingFrom({ pages }, needs)).toEqual([]);
    expect(unvaluedFrom({ pages }, needs)).toEqual(['--mode plan']);
  });

  it('two help formats that would have refused a confined agy turn: Go\'s back-quoted argument name, and a pipe expression in prose before the list (second review, F-F)', () => {
    // Go prints a back-quoted word of the usage in place of the type: `-mode name`
    const go = parseHelp(['Usage of agy.exe:', '  -mode name', '    \tSet the `name` of the mode for this session (accept-edits, auto, plan)', '  -sandbox', '    \tRun sandboxed'].join('\n'));
    expect([...go.flags.keys()].sort()).toEqual(['--mode', '--sandbox']);
    expect(missingFrom({ pages: [{ name: '', read: true, parsed: go }] }, neededBy(['--mode=plan', '--sandbox'], AGY_CONTRACT))).toEqual([]);
    // a description that starts with a flag and goes on is still not a definition
    expect(parseHelp(['Options:', '  --allowedTools <t>', '      --tools default keeps every tool'].join('\n')).flags.has('--tools')).toBe(false);
    // every list the entry holds counts: the prose's a|b does not hide the real one
    expect(valueListed('Use a|b names; one of (accept-edits, auto, plan)', 'plan')).toBe(true);
    expect(valueListed('Use a|b names; one of (accept-edits, auto, plan)', 'yolo')).toBe(false);
  });
});

const CONTRACT: CliContract = {
  pages: [{ name: '', args: ['--help'] }, { name: 'agent', args: ['agent', '--help'] }],
  flags: { '': ['--permission-mode', '--deny'], agent: ['--model'] },
  values: { '--permission-mode': ['plan', 'default'] },
  valued: ['--permission-mode', '--deny', '--model'],
  subcommands: { '': ['agent'], agent: ['stdio'] },
  endOfFlags: '--',
  restricts: { '--deny': 'its deny rules', '--permission-mode plan': 'plan mode' },
};
const checksOf = (pages: CliChecks['pages']): CliChecks => ({ version: '9.9.9', checkedAt: '', pages, result: 'passed', missing: [], unread: [], unvalued: [] });

describe('what a command line needs, and what is missing from a help page', () => {
  it('neededBy follows sub-commands to their own page, takes values after a flag or after =, and stops at the end of the flags', () => {
    expect(neededBy(['--permission-mode', 'plan', '--deny', 'agent', 'agent', '--model=x', 'stdio', '--', '--deny', 'everything'], CONTRACT)).toEqual([
      { page: '', kind: 'flag', name: '--permission-mode' }, { page: '', kind: 'value', name: '--permission-mode', value: 'plan' },
      { page: '', kind: 'flag', name: '--deny' }, { page: '', kind: 'subcommand', name: 'agent' },
      { page: 'agent', kind: 'flag', name: '--model' }, { page: 'agent', kind: 'subcommand', name: 'stdio' },
    ]);
    // three flags, the two values of --permission-mode, and the two sub-commands
    expect(declared(CONTRACT)).toHaveLength(7);
  });

  it('missingFrom names flags, values and sub-commands; a page that was not read checks nothing and is said', () => {
    const pages = [{ name: '', read: true, parsed: parseHelp(withoutOption(GROK_HELP, '--deny')) }, { name: 'agent', read: false, reason: 'no answer within 15 s' }];
    expect(missingFrom({ pages }, declared(CONTRACT))).toEqual(['--deny']);
    const noPlan = [{ name: '', read: true, parsed: parseHelp(GROK_HELP.replace(', plan]', ']')) }];
    expect(missingFrom({ pages: noPlan }, neededBy(['--permission-mode', 'plan'], CONTRACT))).toEqual(['--permission-mode plan']);
    expect(missingFrom({ pages: [{ name: '', read: true, parsed: parseHelp(GROK_HELP.replace('  agent ', '  agentx ')) }] }, neededBy(['agent'], CONTRACT))).toEqual(['the agent command']);
    expect(uncheckedFor({ pages }, neededBy(['agent', '--model', 'm'], CONTRACT))).toEqual(['agent --help: no answer within 15 s']);
  });

  // review of 2026-11-11 (F3/F4): an open agent is never refused for its help; a confined one only for a restriction it needs
  it('a confined agent is refused, naming it, only when an option carrying one of its restrictions is missing; anything else is a notice', () => {
    const pages = [{ name: '', read: true, parsed: parseHelp(withoutOption(GROK_HELP, '--deny')) }, { name: 'agent', read: false, reason: 'no answer within 15 s' }];
    expect(() => checkCommandLine('grok', checksOf(pages), ['--deny', 'x', 'agent', 'stdio'], CONTRACT, false)).toThrow('grok 9.9.9 does not list --deny (its deny rules), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured. Nothing was sent.');
    expect(checkCommandLine('grok', checksOf(pages), ['--deny', 'x', 'agent', 'stdio'], CONTRACT, true)).toEqual({ notices: ['--deny'], unread: ['agent --help: no answer within 15 s'], unvalued: [] });
    // a missing flag carries the restriction of the value this turn gives it (Review's plan), not of another value
    const noMode = [{ name: '', read: true, parsed: parseHelp(withoutOption(GROK_HELP, '--permission-mode')) }];
    expect(() => checkCommandLine('grok', checksOf(noMode), ['--permission-mode', 'plan'], CONTRACT, false)).toThrow(/does not list --permission-mode \(plan mode\)/);
    expect(checkCommandLine('grok', checksOf(noMode), ['--permission-mode', 'default'], CONTRACT, false).notices).toEqual(['--permission-mode']);
    // nothing read: nothing refused, every page said
    expect(checkCommandLine('agy', checksOf([{ name: '', read: false, reason: 'no answer within 15 s' }]), ['--sandbox', '--bogus'], AGY_CONTRACT, false)).toEqual({ notices: [], unread: ['--help: no answer within 15 s'], unvalued: [] });
  });

  it('each adapter marks what carries a restriction, and only that', () => {
    expect(Object.keys(AGY_CONTRACT.restricts!).sort()).toEqual(['--disable-slash-commands', '--mode plan', '--sandbox', '--settings']);
    expect(Object.keys(GROK_CONTRACT.restricts!)).toEqual(expect.arrayContaining(['--permission-mode default', '--permission-mode plan', '--deny', '--disable-web-search']));
  });

  it('the version line, the refusal for none, and what was not measured on a version', () => {
    expect(versionLine('\r\n  1.5.3  \r\nmore')).toBe('1.5.3');
    expect(versionLine('\x1b[1m1.5.3\x1b[0m')).toBe('1.5.3');
    expect(versionLine('')).toBeUndefined();
    expect(() => requireVersion('agy', undefined, '')).toThrow('agy did not report a version, so it could not be checked. Nothing was sent.');
    expect(() => requireVersion('agy', undefined, 'oops')).toThrow('agy did not report a version (it printed "oops"), so it could not be checked. Nothing was sent.');
    expect(() => requireVersion('agy', undefined, '', WRAPPER_NOT_STARTED)).toThrow(/^agy could not be asked its version: it is a command wrapper/);
    expect(unmeasured('1.5.3', ['1.5.0', '1.5.3'], ['a'])).toEqual([]);
    expect(unmeasured('1.6.0', ['1.5.0', '1.5.3'], ['a', 'b'])).toEqual(['a', 'b']);
    expect(unconfirmedLine('agy', '1.6.0', ['1.5.0', '1.5.3'], [])).toEqual([]);
    expect(unconfirmedLine('agy', '1.6.0', ['1.5.0', '1.5.3'], ['a', 'b'])).toEqual(['Not measured on agy 1.6.0 (these were measured on 1.5.0 and 1.5.3): a; b. It runs; what it reports back each turn is still checked.']);
  });

  it('what the card and the record get: each kind of gap apart, and three results, never "passed" for what was not read (F2, F11)', () => {
    const t = { notices: ['--add-dir'], unread: ['--help: no answer within 15 s'], unvalued: ['--mode plan'] };
    expect(helpLines('agy', '1.6.0', t)).toEqual([
      'Options not checked against agy 1.6.0\'s help (--help: no answer within 15 s).',
      'Values not checked against agy 1.6.0\'s help, which lists no choices for them: --mode plan.',
      '--add-dir: passed though agy 1.6.0\'s help does not list it; if it no longer takes it, it stops at its own start, naming it.',
    ]);
    expect(turnGaps({ notReadBack: ['its mode'] })).toEqual({ notReadBack: ['its mode'], unconfirmed: ['its mode'] });
    expect(turnGaps({})).toEqual({});
    expect(reportedChecks(undefined)).toEqual({ result: 'unchecked', unread: ['its help was not read'] });
    expect(reportedChecks({ ...checksOf([]), result: 'unchecked', unread: ['--help: it printed nothing (exit 0)'] })).toEqual({ result: 'unchecked', unread: ['--help: it printed nothing (exit 0)'] });
    expect(reportedChecks({ ...checksOf([]), result: 'missing', missing: ['--deny'] })).toEqual({ result: 'missing', missing: ['--deny'] });
  });

  it('names only this turn\'s own options from a runtime\'s error line, never its other words', () => {
    const args = ['--output-format=stream-json', '--bogus-flag', '--mode=plan'];
    expect(refusedOptions('flags provided but not defined: -bogus-flag', args)).toEqual(['--bogus-flag']);
    expect(refusedOptions("error: unexpected argument '--bogus-flag' found", args)).toEqual(['--bogus-flag']);
    expect(refusedOptions("error: invalid value 'x' for '--mode <MODE>' (token=sk-abc --secret)", args)).toEqual(['--mode']);
    expect(refusedOptions('Loading --mode from the settings', args)).toEqual([]);
  });
});

describe('reading the help of a binary, kept per binary and version', () => {
  const standIn = (body: string) => { const root = tmpDir('aos-cli-help-'), script = path.join(root, 'cli.cjs'); fs.writeFileSync(script, body); return { root, bin: { path: process.execPath, prefixArgs: [script], needsShell: false } }; };

  it('reads a page from stderr with any exit code, keeps the answer, and finds what the contract declares that it lacks', async () => {
    const page = withoutOption(GROK_HELP, '--deny');
    const { bin } = standIn(`const a=process.argv.slice(2);if(a[0]==='agent'){process.stdout.write(${JSON.stringify(GROK_AGENT_HELP)});process.exit(0);}process.stderr.write(${JSON.stringify(page)});process.exit(2);\n`);
    const key = checksKey('probe-key-1', '9.9.9');
    const checks = await probeChecks(key, bin, { ...process.env }, CONTRACT, '9.9.9', 10_000);
    expect(checks.pages.map(p => [p.name, p.read])).toEqual([['', true], ['agent', true]]);
    expect(checks.missing).toEqual(['--deny']);
    expect(checks.result).toBe('missing');
    expect(checks.unread).toEqual([]);
    expect(checks.until).toBeUndefined();
    expect(cachedChecks(key)).toBe(checks);
    // another version of the same binary is read again
    expect(cachedChecks(checksKey('probe-key-1', '9.9.10'))).toBeUndefined();
  }, 30_000);

  it('a page that prints nothing, or no option, is not read: unchecked, nothing refused, and read again after a while (F2)', async () => {
    const { bin } = standIn(`const a=process.argv.slice(2);if(a[0]==='agent'){process.stdout.write('Usage: nothing to see');process.exit(0);}process.exit(0);\n`);
    const key = checksKey('probe-key-2', '1.0.0');
    const checks = await probeChecks(key, bin, { ...process.env }, CONTRACT, '1.0.0', 10_000);
    expect(checks.pages).toEqual([{ name: '', read: false, reason: 'it printed nothing (exit 0)' }, { name: 'agent', read: false, reason: 'no option was found in what it printed' }]);
    expect(checks.missing).toEqual([]);
    expect(checks.result).toBe('unchecked');
    expect(checkCommandLine('x', checks, ['--deny', 'r', 'agent', '--model', 'm', 'stdio'], CONTRACT, false).unread).toEqual(['--help: it printed nothing (exit 0)', 'agent --help: no option was found in what it printed']);
    // kept a few minutes (a turn's preflight and start read it once between them, F8), then read again
    expect(cachedChecks(key)).toBe(checks);
    expect(cachedChecks(key, Date.now() + UNREAD_RETRY_MS + 1000)).toBeUndefined();
    expect(cachedChecks(key)).toBeUndefined();
  }, 30_000);

  it('a page that does not answer in time is ended, its flags go unchecked, and the result stands only a few minutes', async () => {
    const { bin } = standIn(`setTimeout(()=>{},20000);\n`);
    const key = checksKey('probe-key-3', '1.0.0');
    const t0 = Date.now();
    const checks = await probeChecks(key, bin, { ...process.env }, { ...CONTRACT, pages: [CONTRACT.pages[0]!] }, '1.0.0', 800);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(checks.pages).toEqual([{ name: '', read: false, reason: 'no answer within 1 s' }]);
    expect(checks.until! - Date.now()).toBeGreaterThan(UNREAD_RETRY_MS - 10_000);
    expect(await probeChecks(key, bin, { ...process.env }, { ...CONTRACT, pages: [CONTRACT.pages[0]!] }, '1.0.0', 800)).toBe(checks);
  }, 30_000);

  it('never starts a command wrapper whose children a time limit could not end (F9)', async () => {
    const checks = await probeChecks(checksKey('probe-key-4', '1.0.0'), { path: 'C:\\tools\\agy.cmd', needsShell: true }, { ...process.env }, CONTRACT, '1.0.0', 800);
    expect(checks.pages.every(p => !p.read && p.reason === WRAPPER_NOT_STARTED)).toBe(true);
    expect(checks.result).toBe('unchecked');
  });
});
