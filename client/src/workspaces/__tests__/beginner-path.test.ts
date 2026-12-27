import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeStatus } from '@shared/runtime-contract';
import { BEGINNER_TOOLS, mergeBeginner, sanitizeBeginner } from '@shared/beginner';
import { STARTERS, assignRuntimes, folderNameProblem, runtimeChoices, starterSays, type FolderState } from '@shared/starters';
import { defaultPrefs, type WorkspaceRecord } from '@shared/workspaces';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';
import { panelType, offeredPanelTypes } from '../../panels/registry';
import { newAgentStart } from '../../agents/capability';
import { paletteEntries } from '../commands';
import { useWorkspaces } from '../store';
import { chipColumns, listedTools, shownPlaces, shownToolsNow, talkSays, toolTitle, typesIn } from '../beginner';

// the two screens HomeOrStart chooses between, drawn as markers: what is tested is the choice
vi.mock('../Home', () => ({ Home: ({ first }: { first: boolean }) => createElement('div', { 'data-screen': 'home', 'data-first': String(first) }) }));
vi.mock('../StartHere', () => ({ StartHere: () => createElement('div', { 'data-screen': 'first-screen' }) }));
const { HomeOrStart } = await import('../HomeOrStart');
const { draftFor, lookUpNote, NOTHING_LEFT } = await import('../StarterProject');

/**
 * The beginner's path on the page (upgrade plan 5.4, with addition C): which screen takes Home's place, the shorter lists
 * and how they grow, every tool still a search away, the sentences said before anything happens, the folder names Windows
 * refuses, and every runtime offered alike (one, several, none) with each teammate seeded as New team seeds it.
 */

const AT = '2026-11-10T12:00:00.000Z';
const status = (key: RuntimeStatus['key'], over: Partial<RuntimeStatus> = {}): RuntimeStatus => ({ key, label: key, installed: true, accepts: 'any', signedIn: 'unknown', reason: '', checkedAt: AT, ...over });
const ws = (id: string, types: string[]): WorkspaceRecord => ({ id, name: id, projectId: null, layout: null, panels: Object.fromEntries(types.map((t, i) => [`p${i}`, { id: `p${i}`, type: t, params: {}, context: { mode: 'follow' }, createdAt: AT }])), createdAt: AT, updatedAt: AT, revision: 1 } as WorkspaceRecord);
/** The workspace frame's places as NavRail.tsx declares them: their ids and the tools that make each current. */
const FRAME = [
  { id: 'workspace', match: (t: string) => t === 'projects' },
  { id: 'agents', match: (t: string) => ['agents', 'new-managed', 'team'].includes(t) },
  { id: 'conversations', match: (t: string) => ['conversation', 'shared-conversation'].includes(t) },
  { id: 'voice', match: (t: string) => t === 'voice' },
  { id: 'files', match: (t: string) => ['editor', 'explorer', 'terminal', 'media'].includes(t) },
  { id: 'knowledge', match: (t: string) => ['memory', 'notes', 'graph', 'browser'].includes(t) },
  { id: 'activity', match: (t: string) => ['activity', 'managed-activity', 'integration', 'tests', 'changes'].includes(t) },
];
/** HomeOrStart rendered as the page would draw it now. A server render reads a zustand store's initial state (its server
 * snapshot), so for the render the initial state's preferences are the ones the test set. */
function screen(): string | undefined {
  const initial = useWorkspaces.getInitialState(), saved = initial.prefs;
  initial.prefs = useWorkspaces.getState().prefs;
  try { return /data-screen="([^"]+)"/.exec(renderToStaticMarkup(createElement(HomeOrStart, { first: true, onOpenSetup: () => undefined })))?.[1]; }
  finally { initial.prefs = saved; }
}

afterEach(() => useWorkspaces.setState({ prefs: defaultPrefs(), workspaces: [] }));

describe('the screen in Home’s place', () => {
  it('is Home for a setup with no beginner preference (every setup from before) or with the view off, the first screen while it is on', () => {
    useWorkspaces.setState({ prefs: defaultPrefs() });
    expect(screen()).toBe('home');
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: { on: false, since: AT } } });
    expect(screen()).toBe('home');
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: { on: true, since: AT } } });
    expect(screen()).toBe('first-screen');
  });
});

describe('the shorter lists', () => {
  it('a setup with no beginner preference shows every tool and every place', () => {
    useWorkspaces.setState({ prefs: defaultPrefs(), workspaces: [ws('w1', ['canvas', 'activity'])] });
    expect(shownToolsNow()).toBeUndefined();
    expect(shownPlaces(FRAME, shownToolsNow()).map((p) => p.id)).toEqual(FRAME.map((p) => p.id));
    const all = offeredPanelTypes();
    expect(listedTools(all, shownToolsNow())).toEqual({ listed: all, hidden: 0 });
  });

  it('while on: the first tools and places; Voice and Runs & activity once one of their tools is used; everything when off', () => {
    const view = { on: true, since: AT };
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: view }, workspaces: [] });
    const first = shownToolsNow()!;
    expect([...first].sort()).toEqual([...BEGINNER_TOOLS].sort());
    for (const t of BEGINNER_TOOLS) expect(panelType(t), t).toBeDefined();
    expect(shownPlaces(FRAME, first).map((p) => p.id)).toEqual(['workspace', 'agents', 'conversations', 'files', 'knowledge']);
    const all = offeredPanelTypes(), short = listedTools(all, first);
    expect(short.listed.map((t) => t.type).sort()).toEqual([...BEGINNER_TOOLS].filter((t) => all.some((x) => x.type === t)).sort());
    expect(short.hidden).toBe(all.length - short.listed.length);
    // a Live Activity panel in any workspace: the tool and its place come into the lists
    useWorkspaces.setState({ workspaces: [ws('w1', ['activity'])] });
    expect(listedTools(all, shownToolsNow()).listed.some((t) => t.type === 'activity')).toBe(true);
    expect(shownPlaces(FRAME, shownToolsNow()).map((p) => p.id)).toContain('activity');
    // its panel closed, the tool noted as used: it stays
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: { ...view, used: ['activity', 'voice'] } }, workspaces: [] });
    expect(shownPlaces(FRAME, shownToolsNow()).map((p) => p.id)).toEqual(FRAME.map((p) => p.id));
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: { ...view, on: false } } });
    expect(shownToolsNow()).toBeUndefined();
  });

  it('every tool stays reachable: a search in the library lists every match, and the palette is given every tool', () => {
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: { on: true, since: AT } } });
    const all = offeredPanelTypes();
    expect(listedTools(all, shownToolsNow()).listed.some((t) => t.type === 'terminal')).toBe(false);
    expect(listedTools(all, shownToolsNow(), 'terminal').listed.map((t) => t.type)).toContain('terminal');
    // Palette.tsx passes offeredPanelTypes() as it is: "Open Terminal" is a row whatever the view
    const rows = paletteEntries({ workspaces: [], snapshots: [], history: { canUndo: false, canRedo: false }, closed: [], presets: [], starts: [], projects: [], servers: [], panelTypes: all, isMain: true, arrangement: 'landscape', hasActivePanel: false, windowOf: () => undefined });
    expect(rows.some((r) => r.label === 'Open Terminal')).toBe(true);
  });

  it('one name for notes: the notes folder reads “Your notes” in the shorter lists (and is found by it), the app’s quick notes wait; the full view keeps every name', () => {
    useWorkspaces.setState({ prefs: { ...defaultPrefs(), beginner: { on: true, since: AT } }, workspaces: [] });
    const all = offeredPanelTypes(), shown = shownToolsNow();
    const names = listedTools(all, shown).listed.map((t) => toolTitle(t.type, t.title));
    expect(names).toContain('Your notes');
    expect(names).not.toContain('Memory');
    expect(names).not.toContain('Notes');
    // a search finds every tool that answers to the words, so Vault changes (the review of changes to your notes) may come with it
    expect(listedTools(all, shown, 'your notes').listed.map((t) => t.type)).toContain('memory');
    // a tool renamed on screen (Vault changes, now Note changes) is still found by its earlier word
    expect(listedTools(all, shown, 'vault').listed.map((t) => t.type)).toContain('vault-changes');
    useWorkspaces.setState({ prefs: defaultPrefs() });
    expect(toolTitle('memory', 'Memory')).toBe('Memory');
    expect(listedTools(all, shownToolsNow(), 'your notes').listed.map((t) => t.type)).not.toContain('memory');
  });

  it('the used-tools list keeps the newest when it is full, and a garbled value is dropped', () => {
    const many = Array.from({ length: 45 }, (_, i) => `tool-${i}`);
    expect(sanitizeBeginner({ on: true, since: AT, used: many })!.used).toEqual(many.slice(-40));
    expect(mergeBeginner({ on: true, since: AT, used: many.slice(0, 40) }, { used: ['newest'] }, AT)!.used!.at(-1)).toBe('newest');
    expect(sanitizeBeginner({ on: 'yes' })).toBeUndefined();
    expect(typesIn([ws('a', ['canvas', 'editor']), ws('b', ['canvas', 'graph'])]).sort()).toEqual(['canvas', 'editor', 'graph']);
  });
});

describe('what the first screen says and how it lays out', () => {
  it('says what “Talk to …” will do before anything happens, and what to do with no tool', () => {
    expect(talkSays({ key: 'claude' })).toBe('Opens New agent for Claude. You’ll see which Claude account your agents use before you start.');
    expect(talkSays({ key: 'codex' })).toContain('Use my ChatGPT sign-in');
    expect(talkSays({ key: 'local-hermes' })).toMatch(/^Opens New agent for Local · Hermes\. Nothing is sent/);
    expect(talkSays(undefined)).toMatch(/Install one with its maker’s installer, then click Check again/);
  });

  it('lays the tool chips out so none is left alone on a line', () => {
    for (let n = 1; n <= 7; n++) {
      const cols = chipColumns(n), last = n % cols || cols;
      expect(n === 1 || last > 1 || cols === 1, `${n} chips in ${cols} columns`).toBe(true);
    }
  });
});

describe('every runtime alike', () => {
  const all: RuntimeStatus['key'][] = ['claude', 'codex', 'grok', 'antigravity', 'opencode', 'local-strata', 'local-hermes'];

  it('offers every tool detection found, signed in first, and none it did not find', () => {
    const choices = runtimeChoices({ runtimes: [status('claude', { signedIn: 'no' }), status('codex', { installed: false }), status('grok'), status('local-hermes', { signedIn: 'yes' }), status('local-strata', { signedIn: 'not-needed' })] });
    expect(choices.map((c) => c.key)).toEqual(['local-hermes', 'local-strata', 'grok', 'claude']);
    expect(choices.find((c) => c.key === 'local-hermes')).toMatchObject({ backend: 'local', localRuntime: 'hermes' });
    expect(runtimeChoices({ runtimes: [] })).toEqual([]);
  });

  it('each found alone takes every role; with several the reviewer comes from a second tool, never a signed-out one while another is usable', () => {
    for (const key of all) {
      const one = runtimeChoices({ runtimes: [status(key)] });
      for (const s of STARTERS) expect(assignRuntimes(s.roles, one)).toEqual(s.roles.map(() => key));
    }
    expect(assignRuntimes(STARTERS[0]!.roles, runtimeChoices({ runtimes: [status('cursor'), status('local-strata')] }))).toEqual(['local-strata', 'local-strata']);
    expect(assignRuntimes(STARTERS[0]!.roles, runtimeChoices({ runtimes: [status('claude', { signedIn: 'yes' }), status('codex', { signedIn: 'no' })] }))).toEqual(['claude', 'claude']);
    expect(assignRuntimes(STARTERS[0]!.roles, runtimeChoices({ runtimes: [status('codex', { signedIn: 'no' })] }))).toEqual(['codex', 'codex']);
    expect(assignRuntimes(STARTERS[0]!.roles, [])).toEqual([undefined, undefined]);
  });

  it('a starter teammate is seeded as New team seeds one (newDraft with the role\'s policy; Hermes with its network on)', () => {
    expect(draftFor('cursor', 'edit')).toMatchObject({ role: 'edit', network: 'off', access: 'standard' });
    expect(draftFor('claude', 'review')).toMatchObject({ role: 'review', access: 'restricted', network: 'off' });
    expect(draftFor('codex', 'review')).toMatchObject({ role: 'review', access: 'standard' });
    expect(draftFor('local-hermes', 'review')).toMatchObject({ access: 'standard', network: 'on' });
    expect(draftFor('opencode', 'edit')).toMatchObject({ access: 'standard', network: 'on', approvals: 'ask' });
    expect(draftFor('local-strata', 'edit')).toMatchObject({ role: 'edit', access: 'restricted' });
  });

  it('the Researcher may look things up: the runtime’s “Ask when needed” where it offers it, never on by itself, and its card says what it can do', () => {
    const researcher = STARTERS.find((s) => s.id === 'research')!.roles[0]!;
    expect(researcher.looksUp).toBe(true);
    // Claude and Codex in Project Restricted can ask: off until granted, offered when the agent asks
    expect(draftFor('claude', researcher)).toMatchObject({ role: 'edit', network: 'ask' });
    expect(draftFor('codex', { role: 'edit', looksUp: true }).network).not.toBe('on');
    expect(lookUpNote('claude', draftFor('claude', researcher))).toMatch(/^It asks you before it looks anything up on the web/);
    // Grok and Gemini cannot ask: the network stays off and the card says to turn it on under Change permissions
    for (const key of ['grok', 'antigravity'] as const) {
      const d = draftFor(key, researcher);
      expect(d.network, key).toBe('off');
      expect(lookUpNote(key, d), key).toMatch(/this AI tool can’t ask first\. Turn its network on under Change permissions/);
    }
    // Hermes starts with its network on, as New agent starts it; a role that does not look things up is seeded as before
    expect(draftFor('local-hermes', researcher).network).toBe('on');
    expect(draftFor('claude', STARTERS[0]!.roles[0]!).network).toBe('off');
  });

  it('New agent opens set to the selected managed runtime; OpenCode stays managed-only and Local keeps its two variants', () => {
    const def = panelType('new-managed')!;
    const start = (params: Record<string, string>, installed: string[], last?: { provider: 'claude' }) =>
      newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: def.parse(params).provider, installed, last }).provider;
    expect(start({}, ['claude'])).toBe('claude');
    expect(start({ projectId: 'p' }, ['codex'])).toBe('codex');
    expect(start({}, [])).toBe('codex');
    expect(start({}, ['codex'], { provider: 'claude' })).toBe('claude');
    expect(start({ provider: 'codex', brief: 'Keep me' }, ['claude'])).toBe('codex');
    expect(start({ brief: 'Existing draft' }, ['claude'])).toBe('codex');
    for (const provider of MANAGED_RUNTIMES) expect(def.parse({ provider }).provider).toBe(provider);
    expect(MANAGED_RUNTIMES).toContain('opencode');
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: 'opencode' }).provider).toBe('opencode');
    expect(def.parse({ provider: 'local', localRuntime: 'hermes' })).toMatchObject({ provider: 'local', localRuntime: 'hermes' });
    expect(def.parse({ provider: 'nope' }).provider).toBe('codex');
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: 'local', localRuntime: 'hermes' })).toMatchObject({ provider: 'local', localRuntime: 'hermes' });
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: 'local', last: { provider: 'local', localRuntime: 'hermes' } }).localRuntime).toBeUndefined();
  });
});

describe('a starter says what Create makes, from the folder as it is', () => {
  const web = STARTERS.find((s) => s.id === 'web-app')!, code = STARTERS.find((s) => s.id === 'existing-code')!;
  const team = [{ title: 'Builder', label: 'Claude' }, { title: 'Reviewer', label: 'Codex' }];
  const at = (state: FolderState['state'], extra: object = {}) => ({ path: 'C:\\P\\site', state, ...extra }) as FolderState;
  it('a folder not there yet: made, with a README', () => {
    expect(starterSays(web, at('missing'), team)).toBe('Makes the folder C:\\P\\site with a README saying what it is for and adds it as a project, then makes a team of two agents: Builder (Claude) and Reviewer (Codex). Nothing is sent and no agent starts yet. A first message waits in the team conversation for you to send.');
  });
  it('an empty folder gets the README; one with files is added as it is', () => {
    expect(starterSays(web, at('empty'), team)).toMatch(/^Writes a README saying what it is for into the empty folder C:\\P\\site and adds it as a project, then makes a team/);
    expect(starterSays(web, at('files'), team)).toMatch(/^Adds C:\\P\\site as a project as it is \(nothing in it changes\), then makes a team/);
  });
  it('a folder that is already a project is used under its name, and a team is added', () => {
    expect(starterSays(web, at('files', { project: { id: 'p1', name: 'Owner named it' } }), team)).toMatch(/^Uses C:\\P\\site, which is already the project “Owner named it” \(nothing in the folder changes\), then adds a team of two agents/);
  });
  it('a refused folder says why; code that is not there says so; no tool means no team', () => {
    expect(starterSays(web, { path: 'x', state: 'refused', reason: 'It is a whole drive. Nothing was made.' }, team)).toBe('Nothing can be made in that folder: It is a whole drive.');
    expect(starterSays(code, at('missing'), team)).toBe('C:\\P\\site was not found: choose the folder your code is in.');
    expect(starterSays(web, at('missing'), [{ title: 'Builder' }, { title: 'Reviewer' }])).toMatch(/No AI tool was chosen, so no team is made/);
    // none found: said once, in the sentence (the dialog shows no team cards and no separate line)
    const none = starterSays(web, at('missing'), [{ title: 'Builder' }, { title: 'Reviewer' }], false);
    expect(none).toBe('Makes the folder C:\\P\\site with a README saying what it is for and adds it as a project. No AI tool was found on this PC, so no team is made yet. Once one is installed, add teammates from the Team panel.');
  });
  it('a folder reached through a link names where it leads', () => {
    expect(starterSays(web, at('missing', { typed: 'C:\\link\\site' }), team)).toMatch(/^Makes the folder C:\\P\\site \(where C:\\link\\site leads\) with a README/);
  });
  it('a failed Create takes a new key only when the service answered that nothing is left (a lost answer keeps it, so a retry finds what it made)', () => {
    expect(NOTHING_LEFT.test('No room. Nothing was made.')).toBe(true);
    expect(NOTHING_LEFT.test('No room. What this attempt had made was taken back; nothing is left behind.')).toBe(true);
    expect(NOTHING_LEFT.test('No room. What this attempt made was taken back except the team Bees, which is still there.')).toBe(false);
    expect(NOTHING_LEFT.test('Failed to fetch')).toBe(false);
  });
});

describe('folder names Windows refuses', () => {
  it('says why in plain words, before anything is made', () => {
    expect(folderNameProblem('C:\\Projects\\site.')).toMatch(/ends in a dot/);
    expect(folderNameProblem('C:\\Projects\\site \\x')).toMatch(/ends in a space/);
    expect(folderNameProblem('C:\\Projects\\si<te')).toMatch(/character Windows does not allow/);
    expect(folderNameProblem('C:\\Projects\\con')).toMatch(/keeps for a device/);
    expect(folderNameProblem('C:\\PROGRA~1\\x')).toMatch(/short \(8\.3\) name/);
    expect(folderNameProblem('C:\\Projects\\my web app')).toBeUndefined();
  });
});
