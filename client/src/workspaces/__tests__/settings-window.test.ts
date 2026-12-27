import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODULE_IDS, moduleStates, type ModuleId, type ModuleSetting } from '@shared/modules';
import type { StoredSignInReport, StoredSignInStatus } from '@shared/usage-signin';
import { CATEGORIES, SETTINGS, categoryOf, forgetCategory, offeredSettings, openingCategory, rememberCategory, searchSettings, visibleCategories, type CategoryId, type SettingsScope } from '../settings/catalog';
import { SetRow, Toggle } from '../settings/rows';
import { SearchResults, SettingsWindow } from '../settings/SettingsWindow';
import { SettingsPage } from '../ShellSettings';
import type * as IdeQueries from '../ideQueries';
import { ModuleRow } from '../ModuleSettings';
import { AgentAccessView } from '../../trust/AgentAccessSettings';
import { SignInUsageView } from '../../platform/SignInUsage';
import { CHOICES, NotificationTest } from '../../notifications/NotificationSettings';
import { moduleOn, setModules } from '../../modules';
import { DropFolderView } from '../../issues/DropFolderSettings';
import type { DropFolderStatus } from '@shared/issues-drop-folder';

/**
 * The two-pane Settings window (2026-11-12; the owner approved the layout and the mock, "Yes, build it"): every setting sits
 * in exactly one category and each page draws the ones its category lists; the categories of a module that is off are not
 * listed; the search finds settings by name, line and keywords and says plainly when it finds none; a row's long words are
 * behind a real "What this does" button and stay in the page; an on/off setting is a switch a keyboard and a screen reader
 * can use. Pages are drawn without the dialog layer (Modal portals into the shell, which a static render has not got).
 */

// A static page has no running service. Supply only its health response so the
// real About page still renders through SettingsPage with the other categories.
vi.mock('../ideQueries', async (original) => ({
  ...await original<typeof IdeQueries>(),
  useHealth: () => ({ data: { build: { known: true, buildId: '013579bdf246' + 'a'.repeat(52) } } }),
}));

const here = path.dirname(fileURLToPath(import.meta.url));
const source = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');
const draw = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const settingIds = (html: string) => [...html.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1]!);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const ALL_ON: SettingsScope = { moduleOn: () => true, desktop: false, setup: true };
const off = (...ids: ModuleId[]): SettingsScope => ({ ...ALL_ON, moduleOn: (id) => !ids.includes(id) });
const none = () => undefined;
/** The issues drop folder as the service reports it (2026-11-20): on, read once, two issues filed today. */
const DROP_STATUS: DropFolderStatus = {
  on: true, reads: true, folder: 'C:\\Users\\you\\.agentic-os\\issues-inbox', done: 'C:\\Users\\you\\.agentic-os\\issues-inbox\\done', refused: 'C:\\Users\\you\\.agentic-os\\issues-inbox\\refused', from: 'default',
  everyMs: 60_000, settleMs: 5000, limits: { filesPerPass: 10, issuesPerDay: 1000, issuesPerFile: 500, fileBytes: 2097152, keepResults: 200 },
  today: { day: '2026-11-20', created: 2, limit: 1000 }, running: false,
  lastPass: { id: 'drp_1', trigger: 'timer', startedAt: '2026-11-20T10:00:00.000Z', endedAt: '2026-11-20T10:00:00.100Z', files: [{ file: 'backlog.aos-issues.json', movedTo: 'done/20261120-100000-backlog.aos-issues.json', outcome: 'imported', projectId: 'aos', projectName: 'Lattice Aspect', counts: { added: 2, alreadyImported: 0, likelyDuplicates: 0, invalid: 0, failed: 0 } }], created: 2, waiting: { settling: 0, perPass: 1, dailyLimit: 0, locked: 0 }, writing: 0, unknown: 0, notRegular: 0, problems: [] },
};

beforeEach(() => {
  // the interface scale reads the screen (scale.ts autoUiScale); the rest of the page needs no window
  vi.stubGlobal('window', { screen: { availWidth: 1920, availHeight: 1040 }, innerWidth: 1920, innerHeight: 1040 });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setModules(undefined);
  forgetCategory();
});

it('shows the desktop shortcut warning in the open and disables only the test while it is unavailable', () => {
  const draw = (problem?: string | null) => renderToStaticMarkup(createElement(NotificationTest, {
    problem, where: 'More', whereLine: 'Ready', enabled: true, onTest: () => undefined,
  }));
  for (const reason of ['The Start Menu shortcut is missing.', 'The shortcut points to another copy.']) {
    const html = draw(reason);
    expect(html).toContain('<p class="set-note warn">' + reason + '</p>');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('Ready');
  }
  expect(draw()).toContain('Checking this copy of Lattice Aspect');
  expect(draw(null)).toContain('Ready');
  expect(draw(null)).not.toContain('disabled=""');
});

describe('the categories and what each holds', () => {
  it('shows the running build on the About page opened through Settings', () => {
    const html = draw(createElement(SettingsPage, { category: 'about', onClose: none, onOpenGuide: none, onOpenSetup: none }));
    expect(html).toContain('Build 013579bdf246');
    expect(html).not.toContain('013579bdf246' + 'a'.repeat(52));
  });

  it('lists the settings categories in order, ending with About, each with a title and one lead sentence', () => {
    expect(CATEGORIES.map((c) => c.title)).toEqual(['Getting started', 'Appearance', 'Workspaces', 'Agents and access', 'Notes and memory', 'Usage', 'Notifications', 'Issues and Releases', 'Remote and voice', 'Modules', 'Advanced', 'About']);
    for (const c of CATEGORIES) expect(c.lead.length, c.id).toBeGreaterThan(20);
    // the agents page says what the section used to say first: nothing there starts or messages an agent
    expect(CATEGORIES.find((c) => c.id === 'agents')!.lead).toContain('Agents you already have don’t change');
  });

  it('every setting has one id and sits in exactly one listed category, and no category is empty', () => {
    const ids = SETTINGS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    const cats = new Set(CATEGORIES.map((c) => c.id));
    for (const s of SETTINGS) expect(cats.has(s.category), s.id).toBe(true);
    for (const c of CATEGORIES) expect(SETTINGS.some((s) => s.category === c.id), c.id).toBe(true);
  });

  it('with every module on, each page draws exactly the settings its category lists, and no setting is on two pages', () => {
    const pages: Partial<Record<CategoryId, string[]>> = {};
    const page = (category: CategoryId) => settingIds(draw(createElement(SettingsPage, { category, onClose: none, onOpenGuide: none, onOpenSetup: none })));
    for (const c of ['start', 'appearance', 'workspaces', 'notes', 'modules', 'advanced', 'about'] as const) pages[c] = page(c);
    // the usage page reads the service through a shared query a static render cannot ask: drawn from its view
    expect(source('workspaces/ShellSettings.tsx')).toMatch(/case 'usage':\s+return <SignInUsageSettings \/>;/);
    pages.usage = settingIds(draw(createElement(SignInUsageView, { now: 0, onSet: none })));
    // the agents page's assistants appear once there is one; drawn from the section's view with one
    pages.agents = settingIds(draw(createElement(AgentAccessView, { status: { schemaVersion: 2, defaults: { actions: ['read', 'search'], areas: '' }, grants: [] }, defaults: {}, assistants: [{ id: 'helper', name: 'Helper', tools: true }], onWhole: none, onDefault: none, onWithdraw: none, onStart: none, onAssistant: none })));
    // the module pages load their own code (lazy) and read the service first: their rows' ids are in their sources
    const inSource = (rel: string, ids: string[]) => ids.filter((id) => source(rel).includes(`id="${id}"`) || source(rel).includes(`setting="${id}"`) || source(rel).includes(`id: '${id}'`));
    pages.notifications = [...CHOICES.map((c) => `notify-${c.key}`), ...inSource('notifications/NotificationSettings.tsx', ['notify-test'])];
    pages.remote = [...inSource('remote/RemoteAccess.tsx', ['remote-door', 'remote-devices']), ...inSource('voice/VoiceSettings.tsx', ['voice-show', 'voice-limit-call', 'voice-limit-day', 'voice-limit-quiet', 'voice-voice', 'voice-confirm', 'voice-devices', 'voice-hermes', 'voice-hermes-key']), ...inSource('voice/VoiceTalkSettings.tsx', ['voice-talk-path', 'voice-talk-brain', 'voice-talk-engine', 'voice-talk-ears', 'voice-talk-warm', 'voice-talk-check'])];
    expect(source('notifications/NotificationSettings.tsx')).toContain('id={`notify-${c.key}`}');
    // the issues drop folder (2026-11-20) reads the service first: drawn from its view with a status
    pages.issues = settingIds(draw(createElement(DropFolderView, { status: DROP_STATUS, onSet: none, onRead: none, onCopy: none })));
    expect(source('workspaces/ShellSettings.tsx')).toMatch(/case 'issues':\s+return moduleOn\('issues'\) \? <Suspense fallback=\{null\}><DropFolderSettings \/><\/Suspense> : null;/);

    const offered = offeredSettings(ALL_ON);
    for (const c of CATEGORIES) {
      const want = offered.filter((s) => s.category === c.id).map((s) => s.id).sort();
      expect([...new Set(pages[c.id])].sort(), c.id).toEqual(want);
    }
    const drawn = Object.values(pages).flat();
    expect(drawn.length, 'a setting drawn twice').toBe(new Set(drawn).size);
    // the launcher's apps are the desktop window's: offered there, and drawn on Workspaces
    expect(offeredSettings({ ...ALL_ON, desktop: true }).map((s) => s.id)).toContain('apps');
    expect(source('workspaces/settings/pages.tsx')).toContain('id="apps"');
  });

  it('the notifications rows say the module\'s own labels, in step with the search', () => {
    for (const c of CHOICES) expect(SETTINGS.find((s) => s.id === `notify-${c.key}`)?.name, c.key).toBe(c.label);
  });

  it('a module that is off takes its category away, and a shared category stays while either of its modules is on', () => {
    expect(visibleCategories(ALL_ON).map((c) => c.id)).toEqual(CATEGORIES.map((c) => c.id));
    const noneOn = visibleCategories(off('notifications', 'remote', 'voice', 'issues')).map((c) => c.id);
    expect(noneOn).toEqual(['start', 'appearance', 'workspaces', 'agents', 'notes', 'usage', 'modules', 'advanced', 'about']);
    expect(offeredSettings(off('issues')).some((s) => s.id.startsWith('issues-'))).toBe(false);
    expect(offeredSettings(off('notifications', 'remote', 'voice')).some((s) => /^(notify|remote|voice)-/.test(s.id))).toBe(false);
    // the door alone: Remote and voice is listed with the door's settings and none of voice's
    const door = offeredSettings(off('voice')).map((s) => s.id);
    expect(visibleCategories(off('voice')).map((c) => c.id)).toContain('remote');
    expect(door).toContain('remote-door');
    expect(door.filter((id) => id.startsWith('voice-'))).toEqual([]);
    const voice = offeredSettings(off('remote')).map((s) => s.id);
    expect(voice).toContain('voice-show');
    expect(voice.filter((id) => id.startsWith('remote-'))).toEqual([]);
    // the setup again is offered only when the window can open it
    expect(offeredSettings({ ...ALL_ON, setup: false }).map((s) => s.id)).not.toContain('setup');
  });

  it('the page of a module that is off draws nothing of it, through the same switch the service reports', () => {
    setModules(moduleStates(Object.fromEntries(MODULE_IDS.map((id) => [id, !['notifications', 'remote', 'voice', 'issues'].includes(id)]))));
    expect(visibleCategories({ moduleOn }).map((c) => c.id)).not.toContain('notifications');
    expect(visibleCategories({ moduleOn }).map((c) => c.id)).not.toContain('remote');
    expect(visibleCategories({ moduleOn }).map((c) => c.id)).not.toContain('issues');
    for (const category of ['notifications', 'remote', 'issues'] as const) expect(draw(createElement(SettingsPage, { category, onClose: none, onOpenGuide: none }))).toBe('');
  });

  it('the issues drop folder\'s section says the switch, the path with Copy, and the last pass in plain words; off, Read now waits', () => {
    const html = draw(createElement(DropFolderView, { status: DROP_STATUS, onSet: none, onRead: none, onCopy: none }));
    const words = text(html);
    expect(words).toContain('Agents running outside Lattice Aspect on this PC can file new issues by leaving a file here.');
    expect(words).toContain('C:\\Users\\you\\.agentic-os\\issues-inbox');
    expect(words).toContain('Copy path');
    expect(words).toContain('Read 1 file and filed 2 issues; left 1 for the next pass.');
    expect(words).toContain('Any program on this PC can then file issues without a key. They are only ever new issues, never fixes, builds or installs');
    expect(words).toContain('2 issues filed through it today, of 1,000.');
    expect(html).toMatch(/role="switch"[^>]*aria-label="Issues drop folder"[^>]*checked=""|checked=""[^>]*role="switch"[^>]*aria-label="Issues drop folder"/);
    const off = text(draw(createElement(DropFolderView, { status: { ...DROP_STATUS, on: false, reads: false, why: 'The issues drop folder is switched off.' }, onSet: none, onRead: none, onCopy: none })));
    expect(off).toContain('Off: nothing is read, and the folder is left as it is.');
    expect(off).toContain('Not read while it is off.');
    expect(draw(createElement(DropFolderView, { status: { ...DROP_STATUS, on: false, reads: false }, onSet: none, onRead: none, onCopy: none }))).toMatch(/<button class="btn sm" disabled="">(?:(?!<\/button>).)*Read now<\/button>/s);
  });
});

describe('where the window opens', () => {
  const listed = visibleCategories(ALL_ON);
  it('opens the page a link names, then where it was left this session, then Advanced after a recovery, then Getting started', () => {
    expect(openingCategory(undefined, false, listed)).toBe('start');
    expect(openingCategory(undefined, true, listed)).toBe('advanced');
    expect(openingCategory('modules', true, listed)).toBe('modules');
    expect(categoryOf('voice')).toBe('remote');
    expect(openingCategory('remote', false, listed)).toBe('remote');
    rememberCategory('usage');
    expect(openingCategory(undefined, true, listed)).toBe('usage');
    expect(openingCategory('modules', false, listed)).toBe('modules');
  });
  it('passes over a page whose module is off', () => {
    const fewer = visibleCategories(off('remote', 'voice'));
    expect(openingCategory('voice', false, fewer)).toBe('start');
    rememberCategory('remote');
    expect(openingCategory(undefined, false, fewer)).toBe('start');
  });
});

describe('the search', () => {
  it('finds a setting by its name, its line or a keyword, the name\'s own match first, under its category', () => {
    const scale = searchSettings('scale', ALL_ON);
    expect(scale.map((g) => g.category.id)).toEqual(['appearance']);
    expect(scale[0]!.hits.map((s) => s.id)).toEqual(['scale', 'scale-fine']);
    expect(searchSettings('zoom', ALL_ON)[0]!.hits.map((s) => s.id)).toContain('scale');
    expect(searchSettings('wallpaper', ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).toEqual(['backdrop']);
    // a word is found where a word starts: "scale" is not in Tailscale, "only" is in read-only
    expect(searchSettings('scale', ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).not.toContain('remote-door');
    expect(searchSettings('only', ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).toContain('vault-editing');
    // every word must be found
    expect(searchSettings('new agent network', ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).toEqual(['agent-network']);
    // typed quotes and apostrophes find the typographic ones
    expect(searchSettings("beginner's", ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).toEqual(['beginner']);
    expect(searchSettings('spoken "yes"', ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).toEqual(['voice-confirm']);
    // a tool's name finds its usage reading
    expect(searchSettings('cursor', ALL_ON).flatMap((g) => g.hits.map((s) => s.id))).not.toContain('usage-readings');
  });

  it('lists results in the left pane\'s order, and nothing of a module that is off', () => {
    const vault = searchSettings('vault', ALL_ON).map((g) => g.category.id);
    expect(vault).toEqual(CATEGORIES.map((c) => c.id).filter((id) => vault.includes(id)));
    expect(vault).toEqual(expect.arrayContaining(['agents', 'notes']));
    expect(searchSettings('voice', ALL_ON).flatMap((g) => g.hits).some((s) => s.id === 'voice-show')).toBe(true);
    expect(searchSettings('voice', off('voice')).flatMap((g) => g.hits).some((s) => s.module === 'voice')).toBe(false);
  });

  it('an empty search finds nothing (the categories show), and a search that finds nothing says so plainly', () => {
    expect(searchSettings('', ALL_ON)).toEqual([]);
    expect(searchSettings('   ', ALL_ON)).toEqual([]);
    expect(searchSettings('qwertyuiop', ALL_ON)).toEqual([]);
    const html = draw(createElement(SearchResults, { query: 'qwertyuiop', results: [], onOpen: none }));
    expect(text(html)).toContain('No setting matches “qwertyuiop”.');
    expect(html).toContain('role="status"');
  });

  it('shows each hit as a button row under its category\'s name', () => {
    const html = draw(createElement(SearchResults, { query: 'motion', results: searchSettings('motion', ALL_ON), onOpen: none }));
    expect(html).toContain('<h4 class="set-label">Appearance</h4>');
    expect(html).toMatch(/<button type="button" class="set-row set-hit"><span class="what"><b>Motion<\/b><small>Follow Windows, or choose for this app\.<\/small><\/span>/);
    expect(text(html)).toContain('1 setting match “motion”.');
  });
});

describe('the frame', () => {
  const frame = (query = '') => draw(createElement(SettingsWindow, { categories: visibleCategories(ALL_ON), current: 'usage', onPick: none, query, onQuery: none, results: searchSettings(query, ALL_ON), onOpen: none, banner: createElement('div', { className: 'sw-banner warn' }, 'Read-only: the workspaces file is newer.'), children: createElement('p', null, 'THE PAGE') }));

  it('has the search box, the categories in their blocks with the chosen one marked, the small window\'s list, and the page under its title and lead', () => {
    const html = frame();
    expect(html).toContain('<input type="search" class="set-search-input" placeholder="Search settings" aria-label="Search settings" value=""/>');
    expect(html.match(/class="set-cat"/g)).toHaveLength(12);
    expect(html.match(/class="set-gap"/g)).toHaveLength(2);
    expect(html).toContain('<button type="button" class="set-cat" aria-current="page">Usage</button>');
    expect(html).toContain('<select class="set-cat-select" aria-label="Settings section">');
    expect(html).toContain('<h3>Usage</h3>');
    expect(html).toContain(CATEGORIES.find((c) => c.id === 'usage')!.lead);
    expect(html).toContain('THE PAGE');
    // the read-only banner is over the page
    expect(html.indexOf('Read-only: the workspaces file is newer.')).toBeLessThan(html.indexOf('<h3>Usage</h3>'));
  });

  it('while searching: the results show, the page is kept but hidden, the banner stays and no category is marked', () => {
    const html = frame('dim');
    expect(html).toContain('<h3>Search</h3>');
    expect(html).toContain('<div class="set-page" hidden="">');
    expect(html).toContain('THE PAGE');
    expect(html).toContain('Read-only: the workspaces file is newer.');
    expect(html).not.toContain('aria-current');
  });
});

describe('a row and its switch', () => {
  it('"What this does" is a real button that names the words it opens; the words are in the page, hidden until asked', () => {
    const html = draw(createElement(SetRow, { id: 'x', name: 'Name', hint: 'One line.', detail: 'The long words, all of them.' }, createElement('button', null, 'Go')));
    const button = html.match(/<button type="button" class="set-more" aria-expanded="false" aria-controls="([^"]+)">What this does<span aria-hidden="true"> ›<\/span><\/button>/);
    expect(button).not.toBeNull();
    expect(html).toContain(`<div class="set-detail" id="${button![1]}" hidden="">The long words, all of them.</div>`);
    expect(html).toContain('data-setting="x"');
    // a sentence is followed by a space, a phrase by a dot
    expect(text(html)).toContain('One line. What this does');
    expect(text(draw(createElement(SetRow, { name: 'N', hint: 'Read 2m ago', detail: 'd' })))).toContain('Read 2m ago · What this does');
    // a row with nothing more to say has no button
    expect(draw(createElement(SetRow, { name: 'Name', hint: 'One line.' }))).not.toContain('set-more');
  });

  it('a switch is a checkbox with the switch role and the row\'s name, so Space toggles it and a reader says on or off', () => {
    expect(draw(createElement(Toggle, { label: 'Beginner’s view', checked: true, onChange: none }))).toBe('<input type="checkbox" role="switch" class="set-switch" aria-label="Beginner’s view" checked=""/>');
    expect(draw(createElement(Toggle, { label: 'X', checked: false, disabled: true, title: 'Why not', onChange: none }))).toBe('<input type="checkbox" role="switch" class="set-switch" aria-label="X" disabled="" title="Why not"/>');
    // and it shows where the focus is
    expect(source('styles/settings.css')).toMatch(/\.set-switch:focus-visible \{\s*outline: 2px solid var\(--accent-strong\);/);
  });

  it('the on/off settings are switches: the beginner\'s view, the vault folders, notifications, usage, modules and voice', () => {
    expect(draw(createElement(SettingsPage, { category: 'start', onClose: none, onOpenGuide: none }))).toContain('role="switch" class="set-switch" aria-label="Beginner’s view"');
    expect(source('workspaces/settings/pages.tsx')).toContain('<Toggle label={`Editing notes in ${f}`}');
    expect(source('notifications/NotificationSettings.tsx')).toContain('<Toggle label={c.label}');
    expect(source('voice/VoiceSettings.tsx').match(/<Toggle /g)).toHaveLength(3);
    expect(source('remote/RemoteAccess.tsx')).toContain('<Toggle label="Remote access"');
    // no setting is a bare checkbox any more
    for (const rel of ['workspaces/settings/pages.tsx', 'notifications/NotificationSettings.tsx', 'voice/VoiceSettings.tsx', 'platform/SignInUsage.tsx', 'workspaces/ModuleSettings.tsx']) expect(source(rel), rel).not.toContain('type="checkbox"');
  });
});

describe('Usage: a reading per tool', () => {
  const NOW = Date.parse('2026-11-12T18:00:00.000Z');
  const p = (over: Partial<StoredSignInStatus>): StoredSignInStatus => ({ provider: 'claude', tool: 'Claude Code', company: 'Anthropic', via: 'sign-in', on: true, state: 'ok', lastReadingAt: new Date(NOW - 2 * 60_000).toISOString(), explain: 'Lattice Aspect reads the sign-in Claude Code keeps on this PC and asks Anthropic for your usage figure. It never signs in for you, never renews the sign-in, and never sends it anywhere else.', ...over });
  const report = (...providers: StoredSignInStatus[]): StoredSignInReport => ({ checkedAt: new Date(NOW).toISOString(), providers });
  const view = (r?: StoredSignInReport, busy = false) => draw(createElement(SignInUsageView, { report: r, busy, now: NOW, onSet: none }));

  it('shows an archived setting as text without offering a switch for it', () => {
    const active = report(p({}));
    expect(view(active)).not.toContain('Cursor');
    const old = view({ ...active, removedCursorSetting: true });
    expect(text(old)).toContain('Cursor (removed)');
    expect(old).not.toContain('Live usage from Cursor');
  });

  it('each row: the tool, how its last ask went and whose usage it is, the switch, and the server\'s whole paragraph behind "What this does"', () => {
    const anti = p({ provider: 'antigravity', tool: 'Antigravity', company: 'Google', on: false, state: 'off', explain: 'Lattice Aspect reads the sign-in Antigravity keeps in Windows Credential Manager and asks Google for your usage figure. It never signs in for you, never renews the sign-in, and never sends it anywhere else.' });
    const html = view(report(p({}), anti));
    expect(html).toContain('<h4 class="set-label" data-setting="usage-readings">Readings</h4>');
    expect(text(html)).toContain('Claude Code Last read 2m ago · Anthropic · What this does');
    expect(html).toContain('<span class="set-dot ok" aria-hidden="true"></span>');
    expect(html).toContain('<input type="checkbox" role="switch" class="set-switch" aria-label="Live usage from Claude Code" checked=""/>');
    expect(text(html)).toContain('Antigravity Off · Google');
    expect(html).toContain('aria-label="Live usage from Antigravity"/>');
    // the safety paragraph comes from the server and is shown whole
    for (const x of [p({}), anti]) expect(text(html)).toContain(x.explain);
  });

  it('a failed ask is amber with its reason; reading and busy states', () => {
    const html = view(report(p({ state: 'failed', reason: 'The provider did not answer.', lastAttemptAt: new Date(NOW - 5 * 60_000).toISOString() })));
    expect(html).toContain('set-dot warn');
    expect(text(html)).toContain('Last ask failed 5m ago: The provider did not answer · Anthropic');
    expect(view()).toContain('Reading the settings…');
    expect(view(report(p({})), true)).toContain('disabled=""');
  });
});

describe('Modules: a switch per module', () => {
  const setting = (over: Partial<ModuleSetting>): ModuleSetting => ({ id: 'news', label: 'AI news', wired: true, on: true, next: true, about: 'Headlines on Home.', offStops: 'No feed is read.', newInstall: true, needs: [], uses: [], ...over });
  const row = (m: ModuleSetting, viaDoor = false) => draw(createElement(ModuleRow, { m, viaDoor, busy: false, set: none }));
  it('says what it does on its line and what off stops behind "What this does"; on is refused where the On button was', () => {
    const html = row(setting({}));
    expect(html).toContain('<input type="checkbox" role="switch" class="set-switch" aria-label="AI news" checked=""/>');
    expect(text(html)).toContain('AI news Headlines on Home. What this does');
    expect(html).toMatch(/<div class="set-detail" id="[^"]+" hidden=""><p>Off: No feed is read\.<\/p><\/div>/);
    // switched off by the variable: it cannot be turned on here, and says why
    const forced = row(setting({ on: false, next: false, forcedOff: true }));
    expect(forced).toContain('aria-label="AI news" disabled=""');
    expect(forced).toContain('Off because AGENTIC_OS_MODULES_OFF names it.');
    // while it is on, turning it off is always offered
    expect(row(setting({ forcedOff: true }))).not.toContain('disabled=""');
  });
});
