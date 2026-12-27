import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setCrewNames } from '@shared/identity';
import type { RuntimesReport } from '@shared/runtimes';
import type { RuntimeDetectionReport } from '@shared/runtime-contract';
import { RuntimesView } from '../SystemPanel';
import { NebulaRules, RuntimeConfirmed } from '../../teams/permissions';
import type { ManagedSession } from '@shared/unified';

/** System › Runtimes and the New agent wiring (wave 5 P3, 2026-11-05). */
const report = (rulesOk: boolean): RuntimesReport => ({
  checkedAt: new Date().toISOString(),
  nebulaRules: rulesOk ? { ok: true, missing: [], problems: [], file: 'C:\\Users\\t\\.gemini\\antigravity-cli\\settings.json' } : { ok: false, missing: ['command(*)', 'mcp(*)'], problems: [], file: 'C:\\Users\\t\\.gemini\\antigravity-cli\\settings.json' },
  runtimes: [
    { key: 'opencode', provider: 'opencode', found: false },
    { key: 'claude', provider: 'claude', checks: 'any build; managed agents run the Agent SDK’s own', found: true, version: '2.1.300', realTurn: { at: '2026-11-05T09:00:00Z', agents: 12 } },
    { key: 'grok', provider: 'grok', checks: 'any release. Its help is checked for the options a turn uses', found: true, version: 'grok 1.1.0', realTurn: { at: '2026-11-04T09:00:00Z', agents: 1 },
      seen: [{ runtime: 'grok', binary: 'C:\\Users\\t\\.grok\\bin\\grok.exe', version: '1.1.0', firstSeen: '2026-11-11T08:00:00Z', lastSeen: '2026-11-11T09:00:00Z', turns: 3, firstTurnAt: '2026-11-11T08:00:00Z', checks: { result: 'passed', at: '2026-11-11T09:00:00Z' } }, { runtime: 'grok', binary: 'C:\\Users\\t\\.grok\\bin\\grok.exe', version: '1.0.70', firstSeen: '2026-11-04T08:00:00Z', lastSeen: '2026-11-10T09:00:00Z', turns: 9, firstTurnAt: '2026-11-04T08:00:00Z' }] },
    { key: 'antigravity', provider: 'antigravity', checks: 'any release', found: true, version: '1.7.0',
      seen: [{ runtime: 'antigravity', binary: 'C:\\Users\\t\\AppData\\Local\\agy\\bin\\agy.exe', version: '1.7.0', firstSeen: '2026-11-11T08:00:00Z', lastSeen: '2026-11-11T08:00:00Z', turns: 0, checks: { result: 'missing', at: '2026-11-11T08:00:00Z', missing: ['--settings'] } }] },
    { key: 'local-strata', provider: 'local', localRuntime: 'strata', found: true, note: 'A model server over HTTP (2 configured); start one from New agent › Local.' },
  ],
});
const render = (r?: RuntimesReport, error?: string) => renderToStaticMarkup(createElement(RuntimesView, { report: r, error, reload: () => undefined }));

describe('System › Runtimes', () => {
  afterEach(() => setCrewNames(false));
  it('lists each runtime with what was found, what its adapter checks, the newest release seen and its latest real turn, named as the toggle names it', () => {
    setCrewNames(true);
    const html = render(report(true));
    for (const text of ['AI tools', 'Claude · Orion', 'Grok · Vega', 'Gemini · Nebula', 'Local · Strata', '2.1.300', 'not found', 'grok 1.1.0', '<dt>Checks</dt>', 'any build; managed agents run the Agent SDK’s own', 'none yet', '12 agents', 'in place']) expect(html).toContain(text);
    // since 2026-11-11 no runtime here has a pin: only an adapter that still compares versions shows one
    expect(html).not.toContain('<dt>Pinned</dt>');
    expect(html).not.toContain('no single release');
  });
  it('shows the newest release seen, its turns and how its checks went; one whose help lacked an option in amber', () => {
    const html = render(report(true));
    const row = (name: string) => { const i = html.indexOf(`<b>${name}`); return html.slice(i, html.indexOf('</li>', i)); };
    expect(row('Grok')).toMatch(/<dt>Seen<\/dt><dd title="[^"]*">1\.1\.0 · first reply [^·<]+, 3 replies · checks passed<\/dd>/);
    // the binary and the earlier releases are in its title
    expect(row('Grok')).toContain('Earlier: 1.0.70 (9 replies, last ');
    expect(row('Grok')).toContain('C:\\Users\\t\\.grok\\bin\\grok.exe');
    expect(row('Gemini')).toMatch(/<dt>Seen<\/dt><dd class="sy-warn"[^>]*>1\.7\.0 · no reply yet · its help lacks --settings<\/dd>/);
    expect(row('Claude')).not.toContain('<dt>Seen</dt>');
  });
  it('review of 2026-11-11: a help that could not be read is never "checks passed"; a refused turn, a fallback and a waiting Cursor update are said in amber', () => {
    const base = report(true);
    const rows = base.runtimes.map(r => r.key === 'grok' ? { ...r, seen: [{ ...r.seen![0]!, checks: { result: 'unchecked' as const, at: '2026-11-11T09:00:00Z', unread: ['--help: no answer within 15 s'] } }] }
      : r.key === 'antigravity' ? { ...r, seen: [{ ...r.seen![0]!, refused: { at: '2026-11-11T08:30:00Z', turns: 2, reason: 'agy 1.7.0 does not list --sandbox' } }] }
      : r.key === 'claude' ? { ...r, seen: [{ runtime: 'claude' as const, binary: 'C:\\claude.exe', version: '2.1.322', firstSeen: '2026-11-11T08:00:00Z', lastSeen: '2026-11-11T08:00:00Z', turns: 0, fallback: { at: '2026-11-11T08:00:00Z', turns: 1, reason: 'it refused --restricted, which this turn passes', ranOn: '2.1.285' } }] } : r);
    const html = render({ ...base, runtimes: rows });
    const row = (name: string) => { const i = html.indexOf(`<b>${name}`); return html.slice(i, html.indexOf('</li>', i)); };
    expect(row('Grok')).toMatch(/<dd class="sy-warn"[^>]*>1\.1\.0 · first reply [^·<]+, 3 replies · options not checked against its help \(--help: no answer within 15 s\)<\/dd>/);
    expect(row('Grok')).not.toContain('checks passed');
    expect(row('Gemini')).toMatch(/its help lacks --settings · 2 messages refused, last /);
    expect(row('Claude')).toMatch(/2\.1\.322 · no reply yet · couldn’t be used [^,]+, so the built-in 2\.1\.285 ran instead/);
  });
  it('is read only except Nebula’s rules button, shown only while rules are missing', () => {
    expect(render(report(true))).not.toContain('<button');
    const html = render(report(false));
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('missing: command(*), mcp(*)');
    expect(html).toContain('rules to my agy settings');
    expect(html).toContain('C:\\Users\\t\\.gemini\\antigravity-cli\\settings.json');
  });
  it('says when it cannot read the report', () => {
    expect(render(undefined, 'Service not reachable')).toContain('Service not reachable');
    expect(render()).toContain('Checking…');
  });
});

describe('System › Runtimes, signed in or not (upgrade plan 3.2)', () => {
  const at = new Date().toISOString();
  const base = { checkedAt: at, accepts: 'x' } as const;
  const detection: RuntimeDetectionReport = {
    checkedAt: at, freshUntil: at,
    runtimes: [
      { ...base, key: 'claude', label: 'Claude Code', installed: true, version: '2.1.322 (Claude Code)', versionAccepted: true, versionNewer: false, signedIn: 'yes', method: 'claude.ai', reason: 'claude auth status answered: signed in.', probe: 'claude auth status --json', signInCommand: 'claude auth login' },
      { ...base, key: 'codex', label: 'Codex CLI', installed: true, version: 'codex-cli 0.167.0', versionAccepted: true, versionNewer: false, accepts: 'Any release whose app-server offers what the adapter uses', signedIn: 'no', reason: 'codex login status answered: not signed in.', probe: 'codex login status', signInCommand: 'codex login' },
      { ...base, key: 'grok', label: 'Grok CLI', installed: true, version: 'grok 1.1.0', versionAccepted: true, versionNewer: false, accepts: 'Any release: its help is checked for the options a turn uses, and its ACP protocol and mode read back each turn', signedIn: 'unknown', reason: 'No safe way to ask: grok has no status or whoami command.', signInCommand: 'grok login' },
      { ...base, key: 'local-strata', label: 'Local model server', installed: true, signedIn: 'not-needed', reason: 'Not needed.' },
    ],
  };
  const withCodex: RuntimesReport = { ...report(true), runtimes: [...report(true).runtimes, { key: 'codex', provider: 'codex', found: true, version: 'codex-cli 0.167.0', checks: 'any release. The protocol schema it generates for itself is checked for every request and message a turn uses' }] };
  const html = renderToStaticMarkup(createElement(RuntimesView, { report: withCodex, reload: () => undefined, detection, checking: false, checkAgain: () => undefined, openTerminal: () => undefined }));
  const row = (name: string) => { const i = html.indexOf(`<b>${name}`); expect(i).toBeGreaterThan(-1); return html.slice(i, html.indexOf('</li>', i)); };

  it('shows each runtime as one row: found or not, its version, and signed in, not signed in or unknown with the reason', () => {
    expect(html.match(/<li class="pf-member">/g)).toHaveLength(withCodex.runtimes.length);
    expect(row('Claude')).toContain('2.1.322 (Claude Code)');
    expect(row('Claude')).toMatch(/<dt>Signed in<\/dt><dd class="sy-ok"[^>]*>signed in \(claude\.ai\)<\/dd>/);
    expect(row('Claude')).not.toContain('Copy command');
    // no runtime has a pin (Codex since 2026-11-10, the others since 2026-11-11): each row says what its adapter checks,
    // and no release is "newer than this app supports"
    expect(row('Codex')).toContain('<dt>Checks</dt>'); expect(row('Codex')).toContain('The protocol schema it generates for itself');
    expect(html).not.toContain('newer than this app supports'); expect(html).not.toContain('no single release');
    expect(row('Codex')).toMatch(/<dd class="sy-warn"[^>]*>not signed in<\/dd>/);
    expect(row('Codex')).toContain('codex login status answered: not signed in.');
    expect(row('Grok')).toMatch(/<dt>Signed in<\/dt><dd[^>]*>unknown<\/dd>/);
    expect(row('Grok')).toContain('No safe way to ask: grok has no status or whoami command.');
    expect(row('Grok')).toContain('run <code>grok login</code> in a terminal');
    expect(row('Local · Strata')).toContain('not needed');
  });

  it('offers Sign in only for a tool that said it is not signed in: its own command to copy, never run', () => {
    expect(html.match(/Copy command/g)).toHaveLength(1);
    expect(row('Codex')).toContain('Sign in: <code>codex login</code>');
    expect(row('Codex')).toContain('Open a terminal');
    expect(row('Codex')).toContain('can’t type into its terminal without running what it types');
    expect(html).toContain('Check again');
    expect(html).toContain('kept for five minutes');
  });

  it('draws the earlier rows when there is no detection yet', () => {
    const plain = render(report(true));
    expect(plain).not.toContain('Signed in');
    expect(plain).not.toContain('Check again');
  });
});

describe('Nebula’s rules button', () => {
  it('names the real settings file when the service gave it', () => {
    expect(renderToStaticMarkup(createElement(NebulaRules, { onDone: () => undefined, file: 'D:\\home\\settings.json' }))).toContain('D:\\home\\settings.json');
    expect(renderToStaticMarkup(createElement(NebulaRules, { onDone: () => undefined }))).toContain('~/.gemini/antigravity-cli/settings.json');
  });
});

describe('New agent’s wiring (source)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../ManagedPanels.tsx'), 'utf8');
  it('mounts the rules button beside the reason, and its onDone reads the catalog and the rules again in the form', () => {
    expect(src).toMatch(/rules && rulesMissing \? <div className="sw-warn-note new-agent-rules"[^\n]*<NebulaRules file=\{rules\.file\} onDone=\{rulesAdded\} \/>/);
    // the note shows only on the reason that blocks Start (Project Restricted), never on the rules state alone: in Standard
    // Local, with plugins installed, it said "cannot start" with no reason beside a Start nothing blocked (2026-11-23)
    expect(src).not.toMatch(/rules && !rules\.ok \? <div/);
    expect(src).toContain("draft.access === 'restricted' ? nebulaRulesBlock(rules) : undefined");
    expect(src).toContain('or choose Standard Local under Advanced.');
    expect(src).toMatch(/const rulesAdded = \(\) => \{ setRulesEpoch\([^\n]*refreshModels\(\)/);
    expect(src).toContain('refresh } = useModelCatalog(provider, epoch)');
    expect(src).toMatch(/const refreshModels = \(\) => \{ refresh\(\);/);
    expect(src).toMatch(/refresh: \(\) => \{ forceRead\.current = true; retry\(n => n \+ 1\)/);
    expect(src).toMatch(/const force = forceRead\.current;[\s\S]*?managedApi\.catalog\(provider, force\)[\s\S]*?if \(live\) setCatalog\(c\)[\s\S]*?\[provider, epoch, attempt, hermesRunning\]/);
    // the rules state is read again on rulesEpoch, and the editor remounts on it (its own access modes are read again)
    expect(src).toMatch(/\[provider, epoch, rulesEpoch\]/);
    expect(src).toContain('key={`${provider}:${rulesEpoch}`}');
  });
  it('blocks Start while the rules are missing, labels the toggle with runtimeChoice and shows the real-turn line under Start', () => {
    expect(src).toContain('unavailable: catalog?.unavailable ?? subMissing ?? rulesMissing');
    expect(src).toContain('unavailableKind={catalog?.unavailableKind}');
    expect(src).toContain('{runtimeChoice(p)}</button>');
    expect(src).toMatch(/new-agent-start">[\s\S]*?<\/div>\r?\n {4}\{turnLine && !createdId \? <p className="faint tiny new-agent-real">/);
    expect(src).toContain('rememberNewAgent({ provider');
  });
});

describe('the agent’s card: what the runtime confirmed, and what it could not on its release (2026-11-11)', () => {
  const session = (runtime: Record<string, unknown>) => ({ config: { model: 'm', policy: 'review', trustRuntime: true }, effective: { requested: 'review', version: 'agy-1.6.0/nebula-2', runtime, enforcement: [], limitations: [], observedAt: '2026-11-11T10:00:00Z', verified: 'documented' } }) as unknown as ManagedSession;
  it('names the release it ran on, and says in amber what was not measured there, each kind of gap in its own words', () => {
    const html = renderToStaticMarkup(createElement(RuntimeConfirmed, { session: session({ access: 'restricted', reportedVersion: '1.6.0', unmeasured: { on: '1.6.0', measuredOn: ['1.5.0', '1.5.3'], properties: ['its deny rules', '--sandbox restricting its terminal'] }, unconfirmed: ['its deny rules', '--sandbox restricting its terminal'] }) }));
    expect(html).toContain('release 1.6.0');
    expect(html).toContain('<p class="perm-note warn">Not measured on 1.6.0 (measured on 1.5.0 and 1.5.3): its deny rules; --sandbox restricting its terminal.</p>');
  });
  it('review of 2026-11-11: options not checked against its help, options it does not list, a gap not read back and the bundled Claude build are on the card, not only in the stored policy', () => {
    const html = renderToStaticMarkup(createElement(RuntimeConfirmed, { session: session({ reportedVersion: '2.1.285', build: 'bundled', notReadBack: ['its mode: it reported none'], helpUnchecked: ['options not checked against agy 1.6.0\'s help (--help: no answer within 15 s)'], helpNotices: ['--add-dir: passed though agy 1.6.0\'s help does not list it'], fallback: { from: '2.1.322', reason: 'it refused --restricted, which this turn passes', ranOn: '2.1.285' } }) }));
    expect(html).toContain('release 2.1.285 (the Agent SDK&#x27;s bundled build)');
    for (const line of ['Not reported back in this reply: its mode: it reported none.', 'Options not checked against agy 1.6.0&#x27;s help (--help: no answer within 15 s).', '--add-dir: passed though agy 1.6.0&#x27;s help does not list it.', 'Ran on the bundled Claude Code 2.1.285: the installed 2.1.322 could not be driven by this app&#x27;s Claude SDK (it refused --restricted, which this turn passes).']) expect(html).toContain(`<p class="perm-note warn">${line}</p>`);
    // a gap that has nothing to do with the release is not said to be about the release
    expect(html).not.toContain('Not measured on');
  });
  it('says nothing of the kind on a release everything was measured on', () => {
    const html = renderToStaticMarkup(createElement(RuntimeConfirmed, { session: session({ access: 'restricted', reportedVersion: '1.5.3' }) }));
    expect(html).toContain('release 1.5.3');
    expect(html).not.toContain('perm-note warn');
  });
});
