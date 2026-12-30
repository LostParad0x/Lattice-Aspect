import fs from 'node:fs';
import path from 'node:path';
import type { SwarmLanding } from '../../api';
import type { ManagedEvent } from '@shared/unified';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';
import { panelType } from '../../panels/registry';
import { SWARM_PLACE } from '../../workspaces/NavRail';
import { readCoordinatorWriteUp, plainError, cannotKeepToCopy, draftKey, draftPlan, newAgentsWords, previewDraftPermissions, rulesFromPreset, rulesSummary, suggestTeam, swarmStatus, type DraftTeammate, type SwarmDraft } from '../model';
import { RulesScreen, StartScreen, TeamScreen, runtimeEntries } from '../SetupScreens';
import { LiveScreen, ReviewScreen, type NeedsActions } from '../RunScreens';
import { availability, busyRun, NOW, swarmState } from './fixtures';

// The Swarm screens (2026-12-09; docs/design/swarm-redesign-2026-12-09/): what each says, what it offers, and the
// safety rules they keep: only Start starts, Stop everything shows while anything can run, main is never automatic.

const SWARM_DIR = path.resolve(__dirname, '..');
const noop = () => undefined;
const needs: NeedsActions = { reply: noop, dismiss: noop, sendBack: noop, makeIssue: noop, accept: noop, network: noop, more: noop, stopAgain: noop, open: noop };

function draft(): SwarmDraft {
  const team = suggestTeam('feature', availability());
  return { goal: 'Add gamepad support to the menus.', name: '', projectId: 'proj_lodestone', branch: 'main', recipeId: 'feature', coordinator: team.coordinator!, teammates: team.teammates, rules: rulesFromPreset('balanced', 4) };
}

const startProps = (over: Partial<Parameters<typeof StartScreen>[0]> = {}) => ({
  draft: draft(), projects: [{ id: 'proj_lodestone', name: 'Lodestone' }], swarms: [], saved: [], modulesOn: { issues: true, localMedia: false, voice: true }, pickedIssues: [],
  onGoal: noop, onProject: noop, onBranch: noop, onRecipe: noop, onToggleIssue: noop, onDraftTeam: noop, onUseSaved: noop, onDeleteSaved: noop, onOpenSwarm: noop, onVoice: noop, ...over,
});

const liveProps = (run = busyRun(), state = swarmState([busyRun()])) => ({
  run, state, network: [], nowMs: NOW, issuesEnabled: true, onHome: noop, onPause: noop, onResume: noop, onStopAll: noop, onTalk: noop, onStopAgent: noop, onRemoveAgent: noop, onReview: noop, needs,
});

const reviewProps = (run = busyRun(), state = swarmState([busyRun()])) => ({
  run, state, changes: [], nowMs: NOW, issuesEnabled: true, onHome: noop, onBackToLive: noop, onStopAll: noop, onSeeChanges: noop, onLaterIssue: noop, onLaterFix: noop, onKeepAside: noop, onPutIntoMain: noop, onOpenPullRequest: noop, onAnotherRound: noop, onSaveRecipe: noop,
});

describe('1 · Start a swarm', () => {
  it('asks for the goal in plain words, offers every recipe and the project, and says nothing starts yet', () => {
    const html = renderToStaticMarkup(createElement(StartScreen, startProps()));
    expect(html).toContain('What should your swarm work on?');
    expect(html).toContain('Nothing starts until you click Start');
    for (const r of ['Build a feature', 'Fix open issues', 'Review a branch', 'Research and report', 'Make game art', 'My saved recipes']) expect(html).toContain(r);
    expect(html).toContain('Lodestone');
    expect(html).toContain('Draft my team');
    expect(html).toContain('Say it instead');
    // Make game art needs Image and video; with it off the card says so and cannot be picked
    expect(html).toMatch(/disabled=""[^>]*title="Turn on Image and video/);
    expect(html).toContain('No swarms yet');
  });

  it('lists the person’s swarms with plain statuses', () => {
    const run = busyRun();
    const state = swarmState([run]);
    const done = busyRun({ id: 'run_done', title: 'Settings polish', status: 'completed' });
    const swarms = [run, done].map((r) => ({ id: r.id, title: r.title, status: swarmStatus(r, state, [], NOW) }));
    const html = renderToStaticMarkup(createElement(StartScreen, startProps({ swarms })));
    expect(html).toContain('Gamepad menus');
    expect(html).toContain('Needs you');
    expect(html).toContain('Done');
    expect(html).not.toContain('No swarms yet');
  });

  it('says why a swarm cannot be drafted instead of offering a dead button', () => {
    const html = renderToStaticMarkup(createElement(StartScreen, startProps({ noRuntime: 'No runtime is set up on this PC yet.' })));
    expect(html).toContain('No runtime is set up on this PC yet.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Draft my team/);
  });
});

describe('2 · Meet the team', () => {
  it('offers account setup in an otherwise empty draft, never treating a pending or missing tool as ready', () => {
    const av = { agents: [], runtimes: { claude: 'Choose an account', codex: 'Missing', antigravity: 'Checking' },
      setup: { claude: 'account-choice', codex: 'program-missing', antigravity: 'checking' } } as const;
    const html = renderToStaticMarkup(createElement(StartScreen, startProps({ availability: av, noRuntime: 'Choose an account' })));
    expect(html).toContain('Choose Claude account');
    expect(html).not.toContain('Choose Codex account');
    const actions: string[] = [];
    const entries = runtimeEntries(av, s => actions.push('picked ' + s.provider), r => actions.push('choose ' + r));
    for (const item of entries) {
      if (typeof item === 'string' || !('id' in item)) continue;
      if (item.id === 'rt-claude') item.onSelect?.();
      else expect(item.disabled).toBe(true);
    }
    expect(actions).toEqual(['choose claude']);
    expect(suggestTeam('feature', av).coordinator).toBeUndefined();
    const ready = { ...av, setup: {}, runtimes: { claude: null, antigravity: null }, accessWarning: { antigravity: 'Hooks' } };
    const team = suggestTeam('feature', ready);
    expect([team.coordinator, ...team.teammates].every(t => t?.source.provider === 'claude')).toBe(true);
  });

  it('shows model choices per new slot, retains a missing selection and leaves attached agents alone', () => {
    const d = draft();
    const html = renderToStaticMarkup(createElement(TeamScreen, { draft: { ...d,
      coordinator: { ...d.coordinator, source: { kind: 'new', provider: 'claude', model: 'previous' } },
      teammates: [{ ...d.teammates[0]!, source: { kind: 'existing', agentId: 'existing', title: 'My agent', provider: 'codex' } }] },
      availability: availability(), models: {}, modelOptions: { claude: [{ id: 'current', label: 'Current model' }] },
      onRefreshModels: noop, plan: [], onCoordinator: noop, onTeammate: noop, onRemove: noop, onAdd: noop, onBack: noop, onNext: noop, onHome: noop }));
    expect(html.match(/aria-label="Model for /g)).toHaveLength(1);
    expect(html).toContain('previous · unavailable');
    expect(html).toContain('Current model');
    expect(html).toContain('Refresh models');
  });

  it('shows the Coordinator and each teammate with runtime, role, where it works, and the draft plan labelled a draft', () => {
    const d = draft();
    const html = renderToStaticMarkup(createElement(TeamScreen, { draft: d, availability: availability(), models: { claude: 'opus-5.5' }, plan: draftPlan(d.recipeId, d.coordinator, d.teammates), onPlan: noop, onCoordinator: noop, onTeammate: noop, onRemove: noop, onAdd: noop, onBack: noop, onNext: noop, onHome: noop }));
    expect(html).toContain('Coordinator');
    expect(html).toContain('Claude · opus-5.5');
    expect(html).toContain('Codex · its default model');
    expect(html).toContain('Works in its own copy of the project');
    expect(html).toContain('Only reads and can’t change code');
    expect(html).toContain('The plan, first draft');
    expect(html).toMatch(/<button type="button" class="btn sm">Edit<\/button>/);
    expect(html).toContain('made without asking any agent');
    expect(html).toContain('One of my agents');
    expect(html).toContain('New agent');
    expect(html).toContain('A local model');
    // a local model is offered on equal terms, and says why when none runs
    expect(html).toMatch(/disabled=""[^>]*title="No local model running"/);
    // no collaborator's agent: Shared projects does not offer swarm agents
    expect(html).not.toMatch(/collaborator/i);
  });

  it('marks the person’s own agent as attached, not new', () => {
    const d = draft();
    const own: DraftTeammate = { key: draftKey(), role: 'builder', label: 'Mine', duty: 'Builds.', source: { kind: 'existing', agentId: 'ag_x', title: 'Input builder', provider: 'antigravity' } };
    const html = renderToStaticMarkup(createElement(TeamScreen, { draft: { ...d, teammates: [own] }, availability: availability(), models: {}, plan: [], onCoordinator: noop, onTeammate: noop, onRemove: noop, onAdd: noop, onBack: noop, onNext: noop, onHome: noop }));
    expect(html).toContain('Your agent “Input builder”');
    expect(html).toContain('Keeps its own settings and works where it already works');
  });

  it('offers a new Gemini agent as the Coordinator: the engine starts it from Review, as a team does', () => {
    const d = draft();
    const gem = { ...d, coordinator: { ...d.coordinator, source: { kind: 'new' as const, provider: 'antigravity' as const } } };
    const html = renderToStaticMarkup(createElement(TeamScreen, { draft: gem, availability: availability(), models: {}, plan: [], onCoordinator: noop, onTeammate: noop, onRemove: noop, onAdd: noop, onBack: noop, onNext: noop, onHome: noop }));
    expect(html).not.toContain('can’t be the Coordinator');
    expect(html).toMatch(/<button type="button" class="btn primary">Next: ground rules/);
    // with only Gemini and Codex ready, Codex is still preferred, and Gemini is chosen when it is the only one
    expect(suggestTeam('feature', { ...availability(), runtimes: { antigravity: null, codex: null } }).coordinator?.source).toEqual({ kind: 'new', provider: 'codex' });
    expect(suggestTeam('feature', { ...availability(), runtimes: { antigravity: null } }).coordinator?.source).toEqual({ kind: 'new', provider: 'antigravity' });
  });
});

describe('3 · Ground rules', () => {
  it('offers the three presets, plain permissions, per-agent effective scope, the limits, a plain summary and the exact tool names under Advanced', () => {
    const d = draft();
    const preview = previewDraftPermissions(d);
    const html = renderToStaticMarkup(createElement(RulesScreen, { draft: d, summary: rulesSummary(d, 'Lodestone', preview), projectName: 'Lodestone', newAgents: newAgentsWords(d.rules, undefined, preview), preview, cannotKeep: [], onPreset: noop, onRules: noop, onBack: noop, onStart: noop, onSave: noop, onHome: noop }));
    for (const s of ['Ask me often', 'Balanced', 'Suggested', 'Hands-off', 'Agents in total', 'Working at the same time', 'Check in after', 'Pause after', 'In plain words', 'Start swarm', 'Save as a recipe', 'What this team can do', 'can’t change files outside the folders they were given']) expect(html).toContain(s);
    // Mixed Claude/Codex default draft shows Codex as not limited to its copy and NEVER claims untouched files
    expect(html).toContain('Standard Local · not limited to its copy');
    expect(html).toContain('Project Restricted · stays in its copy');
    expect(html).not.toContain('your files stay untouched');
    expect(html).toContain('<summary>Advanced: the exact permissions the swarm gets</summary>');
    expect(html).not.toMatch(/worktree|unconfined|filesystem|sandbox/i);
    expect(html).toContain('swarm_dispatch_task');
    expect(html).toContain('provision_worker');
  });

  it('distinguishes attached existing agents from new agents and shows helper scope on Ground rules', () => {
    const d = draft();
    const own: DraftTeammate = { key: draftKey(), role: 'builder', label: 'My Codex', duty: 'Builds.', source: { kind: 'existing', agentId: 'ag_mine', title: 'My Codex', provider: 'codex' } };
    const dd: SwarmDraft = { ...d, teammates: [own, d.teammates[1]!], rules: { ...d.rules, newAgents: 'copy' } };
    const preview = previewDraftPermissions(dd, {
      existingSessions: [{ id: 'ag_mine', provider: 'codex', title: 'My Codex', config: { access: 'standard', approvals: 'trusted', network: 'on', policy: 'workspace', role: 'edit' } }],
    });
    const html = renderToStaticMarkup(createElement(RulesScreen, { draft: dd, summary: rulesSummary(dd, 'Lodestone', preview), projectName: 'Lodestone', newAgents: newAgentsWords(dd.rules, undefined, preview), preview, cannotKeep: [], onPreset: noop, onRules: noop, onBack: noop, onStart: noop, onSave: noop, onHome: noop }));
    expect(html).toContain('Attached');
    expect(html).toContain('keeps own folder &amp; settings');
    expect(html).toContain('Standard Local · Trusted, not limited to its copy');
    expect(html).toContain('Stay in their own copies');
    expect(html).not.toContain('your files stay untouched');
  });

  it('never lets “Put changes into main” be ticked, and shows the internet line only where it is true', () => {
    const d = draft();
    const render = (dd: SwarmDraft, defaults?: Parameters<typeof newAgentsWords>[1]) => renderToStaticMarkup(createElement(RulesScreen, { draft: dd, summary: '', newAgents: newAgentsWords(dd.rules, defaults), cannotKeep: [], onPreset: noop, onRules: noop, onBack: noop, onStart: noop, onSave: noop, onHome: noop }));
    const html = render(d);
    const main = /<label class="swm-perm locked"><input type="checkbox" disabled=""\/><span><b>Put changes into main<\/b>/;
    expect(html).toMatch(main);
    expect(html).toContain('Never without you: you decide at the end.');
    // as the person's other new agents with no starting point of theirs: runtimes differ, so no one internet sentence is true
    expect(html).toContain('As your other new agents');
    expect(html).not.toContain('Use the internet');
    // the owner's starting point with the internet on: it says so, ticked and locked
    const owner = render(d, { access: 'standard', network: 'on', approvals: 'trusted' });
    expect(owner).toMatch(/<input type="checkbox" disabled="" checked=""\/><span><b>Use the internet<\/b><span class="swm-faint">On, as for your other new agents/);
    expect(owner).toContain('with every tool it has (Trusted)');
    // kept to their own copy: the internet is off, and asked for through Needs you
    const copy = render({ ...d, rules: { ...d.rules, newAgents: 'copy' } }, { access: 'standard', network: 'on' });
    expect(copy).toMatch(/<input type="checkbox" disabled=""\/><span><b>Use the internet<\/b><span class="swm-faint">Off for new agents kept to their copy/);
  });

  it('keeps the hooks warning readable and requires an explicit decision for an inherited restriction', () => {
    const d = draft(), why = 'Gemini cannot run: hooks run commands outside these rules.';
    expect(plainError(new Error(why))).toBe(why);
    d.coordinator = { ...d.coordinator, source: { kind: 'new', provider: 'antigravity' } };
    const render = (checked: boolean) => renderToStaticMarkup(createElement(RulesScreen, {
      draft: d, summary: '', newAgents: newAgentsWords(d.rules, undefined), cannotKeep: [],
      preview: previewDraftPermissions(d, { restrictedUnavailable: { antigravity: why }, ...(checked ? { geminiStandard: true } : {}) }),
      geminiChoice: { checked, change: noop }, onPreset: noop, onRules: noop, onBack: noop, onStart: noop, onSave: noop, onHome: noop,
    }));
    const held = render(false);
    expect(held).toContain(why);
    expect(held).toContain('Use Standard Local for new Gemini agents on this team only');
    expect(held).toMatch(/<button type="button" class="btn primary" disabled="">Start swarm/);
    expect(render(true)).toContain('<button type="button" class="btn primary">Start swarm');
  });

  it('names a new teammate that can’t be kept to its copy when the person asks for that, and holds Start', () => {
    const d = draft();
    const grok: DraftTeammate = { key: draftKey(), role: 'builder', label: 'Builder 3', duty: 'Builds.', source: { kind: 'new', provider: 'grok' } };
    const dd = { ...d, teammates: [...d.teammates, grok], rules: { ...d.rules, newAgents: 'copy' as const } };
    const blocked = cannotKeepToCopy(dd, { grok: 'Grok cannot be confined to its folder on Windows.' });
    expect(blocked.map((t) => t.label)).toEqual(['Builder 3']);
    expect(cannotKeepToCopy({ ...dd, rules: { ...dd.rules, newAgents: 'mine' } }, { grok: 'x' })).toEqual([]);
    const html = renderToStaticMarkup(createElement(RulesScreen, { draft: dd, summary: '', newAgents: newAgentsWords(dd.rules, undefined), cannotKeep: [{ label: 'Builder 3', runtime: 'Grok', why: 'Grok cannot be confined to its folder on Windows.' }], onPreset: noop, onRules: noop, onBack: noop, onStart: noop, onSave: noop, onHome: noop }));
    expect(html).toContain('Builder 3 (Grok) can’t be kept to its own copy on this PC: Grok cannot be confined to its folder on Windows. Choose “As your other new agents”, or swap it on the team.');
    expect(html).toMatch(/<button type="button" class="btn primary" disabled="">Start swarm/);
  });

  it('says plainly what Start is doing, and a refusal in plain words', () => {
    const d = draft();
    const html = renderToStaticMarkup(createElement(RulesScreen, { draft: d, summary: '', newAgents: newAgentsWords(d.rules, undefined), cannotKeep: [], starting: { words: 'Making Builder 1…', done: 1, total: 5 }, error: 'Helpers are off for this swarm.', onPreset: noop, onRules: noop, onBack: noop, onStart: noop, onSave: noop, onHome: noop }));
    expect(html).toContain('Making Builder 1…');
    expect(html).toContain('Helpers are off for this swarm.');
    expect(html).toMatch(/<button type="button" class="btn primary" disabled="">Start swarm/);
  });
});

describe('4 · Watch it work', () => {
  it('offers final review when the last permitted assignment finishes, without asking for a larger grant', () => {
    const run = busyRun({ runningAgentIds: [], tasks: [{ ...busyRun().tasks[0]!, status: 'completed' }], grant: { ...busyRun().grant!, dispatchesUsed: 3, maxDispatches: 3 } });
    const state = swarmState([run], { mailbox: [], reviews: [], agents: swarmState().agents.map(a => ({ ...a, execution: 'finished' })) });
    const html = renderToStaticMarkup(createElement(LiveScreen, liveProps(run, state)));
    expect(html).toContain('Review and finish');
    expect(html).not.toContain('Let it hand out 10 more');
  });

  it('shows the agents, the four columns, the counters, Needs you with one-press answers, and the activity', () => {
    const html = renderToStaticMarkup(createElement(LiveScreen, liveProps()));
    for (const s of ['Gamepad menus', 'Pause', 'Stop everything', 'Talk to the Coordinator', 'Waiting · 1', 'Working · 1', 'Being checked · 1', 'Done · 1', '1 of 4 done', 'Needs you · 2', 'Send back to fix', 'Make an issue', 'Accept as is', 'What happened', 'You started the swarm.']) expect(html).toContain(s);
    expect(html).toContain('Working on task 3');
    // the reviewer's verdict shows on the task it checked
    expect(html).toContain('Changes asked for by Reviewer');
    expect(html).toContain('<span class="swm-faint t-warn">Needs you</span>');
    // usage is not invented: while it is counted it says so, and never a share of a plan
    expect(html).toContain('Counting…');
    expect(html).not.toMatch(/% of (your )?Claude/);
    const counted = renderToStaticMarkup(createElement(LiveScreen, { ...liveProps(), usage: { rows: [{ runtime: 'Claude', tokens: 182_400, turns: 6, counted: 6 }, { runtime: 'Gemini', tokens: 0, turns: 2, counted: 0 }], tokens: 182_400, turns: 8, counted: 6 } }));
    // an agent whose last turn failed says so, with its reason on hover, rather than Ready
    const failed = renderToStaticMarkup(createElement(LiveScreen, { ...liveProps(), failedTurns: new Map([['ms_rev', 'Refused before input.']]) }));
    expect(failed).toContain('<span class="swm-faint t-bad" title="Refused before input.">Its last reply failed</span>');
    expect(counted).toContain('<b>182.4k tokens</b><span class="swm-faint">Claude 182.4k · Gemini 0 · 2 turns of 8 reported no figure</span>');
  });

  it('a run that ended keeps the time it ended at (2026-12-30: a stopped one went on counting)', () => {
    const show = (over: Parameters<typeof busyRun>[0]) => { const run = busyRun(over); return renderToStaticMarkup(createElement(LiveScreen, liveProps(run, swarmState([run])))); };
    expect(show({})).toContain('<b>38 min of 2 h</b>');
    expect(show({ status: 'cancelled', updatedAt: new Date(NOW - 20 * 60_000).toISOString() })).toContain('<b>18 min of 2 h</b>');
  });

  it('keeps a removed agent with unconfirmed custody visible with participant-specific controls', () => {
    const run = busyRun({ runningAgentIds: [], bindings: [], removedAgentIds: ['ag_rev'],
      uncertainParticipants: [{ agentId: 'ag_rev', managedSessionId: 'ms_rev' }] });
    const html = renderToStaticMarkup(createElement(LiveScreen, liveProps(run, swarmState([run]))));
    expect(html).toContain('Removed · stop unconfirmed');
    expect(html).toContain('Retry stopping Reviewer');
    expect(html).not.toContain('Claude · your agent');
    expect(html).toContain('Retry stopping this agent');
    expect(html).toContain('could not confirm that Reviewer stopped');
    expect(html).toMatch(/Removed · stop unconfirmed[^]*?>Open<\/button>/);
    expect(html).not.toContain('Retry stopping the whole swarm');
  });

  it('keeps one recovery card and its conversation when the agent registry is unavailable', () => {
    const run = busyRun({ runningAgentIds: [], bindings: [], removedAgentIds: ['ag_rev'],
      uncertainParticipants: [{ agentId: 'ag_rev', managedSessionId: 'ms_rev' }] });
    const state = swarmState([run], { mailbox: [], reviews: [] });
    const unavailable = { ...state, agents: state.agents.filter(a => a.agentId !== 'ag_rev') };
    const html = renderToStaticMarkup(createElement(LiveScreen, liveProps(run, unavailable)));
    expect.soft(html.match(/>Retry stopping this agent<\/button>/g)).toHaveLength(1);
    expect.soft(html).toMatch(/Removed · stop unconfirmed[^]*?>Open<\/button>/);
    expect.soft(html).toContain('AI tool unknown');
    expect(html).not.toContain('Local · your agent');
  });

  it('keeps Stop everything on screen while anything can run, including after a stop Lattice Aspect could not confirm', () => {
    const paused = busyRun({ status: 'paused' });
    expect(renderToStaticMarkup(createElement(LiveScreen, liveProps(paused, swarmState([paused]))))).toContain('Stop everything');
    const unconfirmed = busyRun({ status: 'cancelled', runningAgentIds: [], hasUncertainCustody: true });
    const html = renderToStaticMarkup(createElement(LiveScreen, liveProps(unconfirmed, swarmState([unconfirmed]))));
    expect(html).toContain('Stop everything');
    expect(html).toContain('Review and finish');
  });
});

describe('5 · Review and finish', () => {
  function fragment(seq: number, text: string, over: Partial<ManagedEvent> = {}): ManagedEvent {
    return { id: String(seq), seq, sessionId: 'ms_lead', generation: 'g', observedAt: new Date(NOW).toISOString(), kind: 'text', actionId: 'current', text, ...over };
  }

  it('reads a stopped Coordinator reply across pages without turning tokens into lines or losing whitespace', async () => {
    const pieces = ['I', "'ll", ' start', ' ', 'by', ' inspect', 'ing', ' the', ' schedule', '.', '\n', '\n', '## Harbor Day\n', '- Ferry at **10:00**\n', '- Parade at 10:30'];
    const events = [fragment(1, 'Earlier reply', { actionId: 'previous' }), ...pieces.map((t, i) => fragment(i + 2, t))];
    const text = await readCoordinatorWriteUp(async (cursor) => ({
      events: cursor ? events.slice(7) : events.slice(0, 7), reset: false, hasMore: !cursor, cursor: cursor ? events.length : 7,
    }), new AbortController().signal);
    expect(text).toBe(pieces.join(''));
    const run = busyRun({ status: 'cancelled', runningAgentIds: [] });
    const html = renderToStaticMarkup(createElement(ReviewScreen, { ...reviewProps(run, swarmState([run])), writeUp: { text } }));
    expect(html).toContain('start by inspecting the schedule.');
    expect(html).toContain('<li>Ferry at <strong>10:00</strong></li>');
    expect(html).not.toContain('Earlier reply');
  });

  it('keeps paragraphs between messages and steps while excluding tool contents and nested replies', async () => {
    const events = [
      fragment(1, 'First.', { itemId: 'first' }), fragment(2, 'Then', { itemId: 'second' }),
      fragment(3, 'hidden', { kind: 'usage' }), fragment(4, ' this.', { itemId: 'second' }),
      fragment(5, 'shell details', { kind: 'tool' }), fragment(6, 'Last.'), fragment(7, 'child', { parentId: 'sub' }),
    ];
    expect(await readCoordinatorWriteUp(async () => ({ events, cursor: 7, hasMore: false, reset: false }), new AbortController().signal)).toBe('First.\n\nThen this.\n\nLast.');
  });

  it('replaces reset pages, keeps a long report intact, and renders tables, code and inert images', async () => {
    const report = 'Harbor '.repeat(390) + '\n\n| Boat | Time |\n|---|---|\n| Ferry | 10:00 |\n\n```txt\n  keep spacing\n```\n\n![pier](https://example.invalid/never) [file](file:///private)';
    const text = await readCoordinatorWriteUp(async (cursor) => ({
      events: [fragment(1, cursor ? report : 'discarded')], cursor: 1, reset: !!cursor, hasMore: !cursor,
    }), new AbortController().signal);
    expect(text).toBe(report);
    const run = busyRun({ status: 'completed', runningAgentIds: [] });
    const html = renderToStaticMarkup(createElement(ReviewScreen, { ...reviewProps(run, swarmState([run])), writeUp: { text } }));
    for (const needle of ['<table>', '<td>Ferry</td>', '  keep spacing', '[pier]']) expect(html).toContain(needle);
    expect(html).not.toMatch(/<img|href="file:/);
  });

  it('never publishes a stale or incomplete report on abort or stalled pagination', async () => {
    const ctl = new AbortController();
    const partial = { events: [fragment(1, 'partial')], cursor: 1, reset: false, hasMore: true };
    await expect(readCoordinatorWriteUp(async () => partial, ctl.signal)).rejects.toThrow('read to the end');
    await expect(readCoordinatorWriteUp(async () => { ctl.abort(); return { ...partial, hasMore: false }; }, ctl.signal)).rejects.toThrow();
    expect(await readCoordinatorWriteUp(async () => ({ ...partial, events: [fragment(1, ' \n ')], hasMore: false }), new AbortController().signal)).toBe('');
  });

  it('never claims every agent stopped unless it is confirmed, and says how to settle it', () => {
    const run = busyRun({ status: 'cancelled', runningAgentIds: [] });
    const html = renderToStaticMarkup(createElement(ReviewScreen, reviewProps(run, swarmState([run]))));
    expect(html).not.toContain('Every agent has stopped');
    expect(html).toContain('still running');
    expect(html).toContain('Stop everything');
    const state = swarmState([run]);
    const idle = { ...state, agents: state.agents.map((a) => ({ ...a, execution: 'idle' })) };
    const ok = renderToStaticMarkup(createElement(ReviewScreen, reviewProps(run, idle)));
    expect(ok).toContain('Every agent has stopped');
  });

  it('offers the write-up, changes per task with the verdict, left for later, and the three choices', () => {
    const run = busyRun({ status: 'completed', runningAgentIds: [] });
    const state = swarmState([run]);
    const team = [{ agentId: 'ag_b2', sessionId: 'ms_b2', label: 'Input builder', provider: 'Gemini', isLead: false, kind: 'existing' as const, removed: false, running: false, slot: 2 }];
    const html = renderToStaticMarkup(createElement(ReviewScreen, { ...reviewProps(run, state), writeUp: { text: 'Every menu now works with a controller.' }, changes: [{ task: run.tasks[1]!, who: team[0], files: 4, verdict: 'changes_requested' }] }));
    for (const s of ['From the Coordinator', 'Every menu now works with a controller.', 'What changed, by task', 'Controller input layer', '4 changed files', 'Changes asked for', 'See changes', 'Left for later', 'Map zoom still needs a mouse.', 'Put it into main', 'Open a pull request instead', 'Keep it aside, decide later', 'Send to the same team', 'Save as recipe']) expect(html).toContain(s);
    // while the copies are combined, neither press is offered
    expect(html).toContain('Combining the agents’ copies…');
    expect(html).toMatch(/<button type="button" class="btn swm-choice" disabled=""><b>Put it into main<\/b><span class="swm-faint">Combining the copies…/);
    expect(html).toContain('swarm/b1');
    expect(html).toContain('aria-label="What should change in another round"');
    expect(html).toContain('nothing starts until you click Start');
  });

  it('shows all the changes together and offers Put into main and a pull request only when they can happen, with the reason when not', () => {
    const run = busyRun({ status: 'completed', runningAgentIds: [] });
    const state = swarmState([run]);
    const landing: SwarmLanding = {
      files: [{ path: 'src/menu.ts', who: 'Menu builder', status: 'modified', outcome: 'applied', adds: 12, dels: 3 }, { path: 'src/pad.ts', who: 'Input builder', status: 'added', outcome: 'applied', adds: 40, dels: 0 }],
      conflicts: [], leftOut: [], outside: [{ who: 'Orion', why: 'An agent you attached works in its own place; bring its changes in from its own conversation or team.' }],
      folder: { top: 'C:/p', branch: 'main' }, baseBranch: 'main', putIn: { ok: true }, pullRequest: { ok: true, remote: 'origin', base: 'main' },
    };
    const ok = renderToStaticMarkup(createElement(ReviewScreen, { ...reviewProps(run, state), landing }));
    expect(ok).toContain('2 files from 2 agents, merged together onto main.');
    expect(ok).toContain('<code>src/pad.ts</code><span class="swm-faint">Input builder · new · +40 −0</span>');
    expect(ok).toContain('Orion: An agent you attached works in its own place');
    // the swarm has ended and the work can go in: Put it into main leads, and the disabled Keep aside no longer does
    expect(ok).toContain('<button type="button" class="btn primary swm-choice"><b>Put it into main</b><span>Into the project folder on main; you commit it</span></button>');
    expect(ok).toMatch(/<button type="button" class="btn swm-choice" disabled=""><b>Keep it aside, decide later/);
    expect(ok).toContain('Pushes a swarm branch to origin, into main');
    const blocked: SwarmLanding = { ...landing, conflicts: [{ path: 'src/menu.ts', who: 'Input builder', with: ['Menu builder'], detail: '1 overlapping change' }], putIn: { ok: false, why: '1 file can’t be combined: …' }, pullRequest: { ok: false, why: 'This project has no GitHub remote, so there is nowhere to open a pull request.' } };
    const no = renderToStaticMarkup(createElement(ReviewScreen, { ...reviewProps(run, state), landing: blocked }));
    expect(no).toContain('<code>src/menu.ts</code> Menu builder and Input builder changed the same lines. Settle it in one agent’s copy, then look again.');
    expect(no).toMatch(/<button type="button" class="btn swm-choice" disabled="" title="1 file can’t be combined: …"><b>Put it into main/);
    expect(no).not.toContain('btn primary swm-choice');
    expect(no).toMatch(/disabled="" title="This project has no GitHub remote, so there is nowhere to open a pull request."><b>Open a pull request instead/);
  });
});

describe('the Swarm place and its safety rules', () => {
  it('the Swarm place opens the new screens; saved layouts keep references only', () => {
    expect(SWARM_PLACE.match('native-workspace')).toBe(true);
    const entry = panelType('native-workspace')!;
    expect(entry.title).toBe('Swarm');
    expect(entry.parse({ screen: 'live', runId: 'run_busy', tab: 'teammates', goal: 'secret draft' })).toEqual({ screen: 'live', runId: 'run_busy' });
    expect(entry.parse({ screen: 'bogus' })).toEqual({});
  });

  it('only Start and the person’s one-press answers reach the engine; rendering a screen calls nothing', () => {
    const screens = ['SetupScreens.tsx', 'RunScreens.tsx', 'parts.tsx', 'model.ts'].map((f) => fs.readFileSync(path.join(SWARM_DIR, f), 'utf8'));
    for (const src of screens) {
      expect(src).not.toMatch(/\bapi\.\w+\(|managedApi|fetch\(|import \{[^}]*\bapi\b[^}]*\} from '\.\.\/api'/);
    }
    const start = fs.readFileSync(path.join(SWARM_DIR, 'start.ts'), 'utf8');
    expect(start).not.toMatch(/import \{[^}]*\bapi\b[^}]*\} from '\.\.\/api'|managedApi|fetch\(/);
    const view = fs.readFileSync(path.join(SWARM_DIR, 'SwarmView.tsx'), 'utf8');
    // the run is created in exactly one place: Start
    expect(view.match(/api\.swarmCreateRun/g)?.length).toBe(1);
    expect(view).toMatch(/const onStart = async/);
    // no send ever wakes an agent unless it is the person's own answer
    expect(view).not.toMatch(/swarmDispatch|dispatch\(/);
  });

  it('swarm.css takes every colour from the theme and adapts step rail & hero at compact widths (<= 460px)', () => {
    const css = fs.readFileSync(path.join(SWARM_DIR, 'swarm.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(\s*\d/i);
    expect(css).not.toMatch(/\bhsla?\(/i);
    expect([...css.matchAll(/(?:^|[;{\s])(--th-[a-z0-9-]+)\s*:/g)]).toEqual([]);
    const known = new Set(Object.keys(compileTheme(builtinTheme('signal')!.appearance).vars));
    expect([...css.matchAll(/var\(\s*(--th-[a-z0-9-]+)/g)].map((m) => m[1]!).filter((k) => !known.has(k))).toEqual([]);
    expect(css).toMatch(/\.swm-root\s*\{[^}]*container-type:\s*inline-size/);
    expect(css).toMatch(/@container\s*\(max-width:\s*460px\)/);
    expect(css).toMatch(/\.swm-steps\s*\{[^}]*flex-wrap:\s*wrap/);
  });

  it('writes Lattice Aspect, never the earlier name, and no internal term on the beginner path', () => {
    const d = draft();
    const html = [
      renderToStaticMarkup(createElement(StartScreen, startProps())),
      renderToStaticMarkup(createElement(TeamScreen, { draft: d, availability: availability(), models: {}, plan: draftPlan(d.recipeId, d.coordinator, d.teammates), onCoordinator: noop, onTeammate: noop, onRemove: noop, onAdd: noop, onBack: noop, onNext: noop, onHome: noop })),
      renderToStaticMarkup(createElement(LiveScreen, liveProps())),
    ].join('\n');
    expect(html).not.toMatch(/Agentic OS/i);
    expect(html).not.toMatch(/RunGrant|Lead Agent|Orchestrator|scoped worker|dispatch|mailbox|binding/i);
  });
});
