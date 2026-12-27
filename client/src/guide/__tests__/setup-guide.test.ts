import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeStatus } from '@shared/runtime-contract';
import { describeAccess } from '@shared/access';
import { GUIDE_RUNTIMES, NATIVE_CLAUDE_CODE, guideAccount, guideConfig, type GuideStep, type GuideView } from '@shared/guide';
import type { AccountRouteState } from '@shared/unified';
import { RUNTIME_KEYS } from '@shared/runtimes';
import { RUNTIME_SHORT, backendOf, runtimeChoices } from '@shared/starters';
import { GUIDE_REPLY_WAIT_MS, GuideBandView, StartGuide, StepCard, guideAccessProblem, guideChoice, guideModes, guideReplyStatus, guideSays, guideSees, madeResult, timeline } from '../SetupGuide';
import type { ManagedAction } from '@shared/unified';

import { StartHere } from '../../workspaces/StartHere';
import { accessReadIsCurrent } from '../../teams/access';

/**
 * The setup guide on the page (upgrade plan, addition B): Start here's new entry above its four starting points, the band in
 * each state (reading, one tool, several, none, a guide running, not offered), the start form's modes per runtime, and the
 * step card in each state, as the page draws them.
 */
// The real modal uses a document portal. Render its actual contents and footer inline for the server-rendered check.
vi.mock(import('../../components/ui'), async original => ({
  ...await original(),
  Modal: ({ children, footer }) => createElement('section', null, children, footer),
}));
const AT = '2026-11-11T12:00:00.000Z';
const status = (key: RuntimeStatus['key'], over: Partial<RuntimeStatus> = {}): RuntimeStatus => ({ key, label: RUNTIME_SHORT[key], installed: true, accepts: 'any', signedIn: 'unknown', reason: '', checkedAt: AT, ...over });
const detection = (keys: RuntimeStatus['key'][]) => ({ checkedAt: AT, freshUntil: AT, runtimes: RUNTIME_KEYS.map((k) => status(k, { installed: keys.includes(k) })) });
const noop = () => undefined;
const band = (over: Partial<Parameters<typeof GuideBandView>[0]> = {}) => {
  const d = over.detection ?? detection(['claude']);
  const choices = over.choices ?? runtimeChoices(d);
  return renderToStaticMarkup(createElement(GuideBandView, { choices, detection: d, checking: false, checkAgain: noop, view: { offered: true, steps: [] }, chosen: choices[0], onOpen: noop, onEnd: noop, onSetAside: noop, ...over }));
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('Start here’s new entry', () => {
  it('groups the optional local setup with the guide action and keeps the choice to start separate', () => {
    const group = band({ onLocalSetup: noop }).match(/class="sh-acts sh-guide-acts">([\s\S]*?)<\/div>/)?.[1] ?? '';
    expect(group.match(/<button /g)).toHaveLength(2);
    expect(text(group)).toContain('Start the guide on Claude');
    expect(text(group)).toContain('Set up your own local model');
    expect(band()).not.toContain('Set up your own local model');
  });

  it('stands above the four starting points, which stay as they were', () => {
    const html = renderToStaticMarkup(createElement(StartHere, { onOpenSetup: noop }));
    // drawn as a server render draws it: before the guide's view is read, the band says it is reading
    const at = html.indexOf('aria-label="Set up with a guide"'), grid = html.indexOf('class="sh-grid"');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(grid);
    for (const card of ['Talk to an agent', 'Start from a starter project', 'Your notes']) expect(html).toContain(card);
  });
});

/** The service's account lines, made by the shared function from routes shaped as server/agents/managed/account-routes.ts
 * answers them (the server test reads them from the real routes). */
const claudeRoute = (current: AccountRouteState['current'], keySet: boolean, subscription?: AccountRouteState['choices'][number], claudeSubscription?: AccountRouteState['claudeSubscription']): AccountRouteState => ({ provider: 'claude', current, choices: [...(subscription ? [subscription] : []), { id: 'api-key', label: 'An Anthropic API key', note: 'Claude uses ANTHROPIC_API_KEY, and Anthropic bills that key separately from any Claude subscription.', available: keySet }], ...(claudeSubscription ? { claudeSubscription } : {}) });
const codexRoute = (current: AccountRouteState['current'], keySet: boolean): AccountRouteState => ({ provider: 'codex', current, choices: [{ id: 'chatgpt', label: 'My ChatGPT sign-in', note: '', available: true }, { id: 'apiKey', label: 'An OpenAI API key', note: '', available: keySet }] });
const accounts = (claude: AccountRouteState, codex: AccountRouteState): NonNullable<GuideView['accounts']> => Object.fromEntries(RUNTIME_KEYS.map((k) => [k, guideAccount(k, { claude, codex })]));
const NEW_INSTALL = accounts(claudeRoute(null, false), codexRoute(null, false));
const KEY_ROUTE = accounts(claudeRoute({ id: 'api-key', label: 'An Anthropic API key', fixed: false }, true), codexRoute({ id: 'chatgpt', label: 'My ChatGPT sign-in', fixed: false }, false));

describe('the band', () => {
  it('says what will start, on which tool and whose account (from the account route, with who bills it), before anything happens', () => {
    const one = text(band({ view: { offered: true, steps: [], accounts: KEY_ROUTE } }));
    expect(one).toContain('Set up with a guide');
    expect(one).toContain('Starts one agent on Claude, using an Anthropic API key (ANTHROPIC_API_KEY), which Anthropic bills, not a Claude subscription.');
    expect(one).not.toMatch(/signed in with on this PC/);
    expect(one).toContain('You choose when to send the first message.');
    expect(one).toContain('only when you click a step’s card');
    expect(one).toContain('Start the guide on Claude…');
    expect(band()).not.toContain('role="radiogroup"');
    const codex = text(band({ detection: detection(['codex']), view: { offered: true, steps: [], accounts: KEY_ROUTE } }));
    expect(codex).toContain('Starts one agent on Codex, using your ChatGPT sign-in in Codex, which counts against that plan.');
  });
  it('a new install gives each unavailable runtime one plain next step, and neither starts a managed guide by itself', () => {
    // Claude alone, with no route and no key for the Windows account: native Claude Code is optional, not a false managed start.
    const view: GuideView = { offered: true, steps: [], accounts: NEW_INSTALL };
    const html = band({ view });
    expect(text(html)).toContain('Sign in to Claude Code with your Claude subscription, then check again.');
    expect(html).toContain('Start the guide on Claude…');
    expect(html).not.toMatch(/<button class="hm-go" disabled=""[^>]*>Start the guide on Claude…/);
    expect(NATIVE_CLAUDE_CODE.command).toBe('claude');
    // Codex with no route: its account is chosen in the start form, so the band says so and Start opens that form
    const codex = band({ detection: detection(['codex']), view });
    expect(text(codex)).toContain('Press Use my ChatGPT sign-in to use your plan, or choose An OpenAI API key for separately billed use. Then the guide starts one agent on Codex.');
    expect(codex).not.toMatch(/<button class="hm-go" disabled=""/);
    // with both found, the band offers the one whose account can be chosen, then one that is ready
    const both = runtimeChoices(detection(['claude', 'codex']));
    expect(guideChoice(both, view, 'claude')?.key).toBe('codex');
    expect(guideChoice(both, { accounts: KEY_ROUTE }, 'codex')?.key).toBe('codex');
    expect(guideChoice(both, { accounts: accounts(claudeRoute({ id: 'api-key', label: 'An Anthropic API key', fixed: false }, true), codexRoute(null, false)) }, 'codex')?.key).toBe('claude');
  });
  it('opens OpenCode in Controlled with Trusted disclosed, unchecked and separate from the ordinary sign-in', () => {
    const d = detection(['opencode']), choices = runtimeChoices(d);
    const html = renderToStaticMarkup(createElement(StartGuide, { choices, choice: choices[0]!, detection: d, onClose: noop, onStarted: noop }));
    expect(html).toMatch(/<input[^>]*type="radio"[^>]*checked=""[^>]*\/> Controlled · configured local model/);
    expect(html).toMatch(/<input(?=[^>]*type="radio")(?![^>]*checked)[^>]*\/> Trusted · my signed-in OpenCode provider/);
    expect(text(html)).toContain('outside the guide folder, without asking on a Lattice card');
    expect(html).not.toContain('Or enter your OpenCode provider/model');
  });
  it('gives a stuck subscriber the same recovery step in the start window and its footer', () => {
    const choices = runtimeChoices(detection(['claude'])), fix = 'Sign in to Claude Code, then press Check again.';
    const html = renderToStaticMarkup(createElement(StartGuide, { choices, choice: choices[0]!, accounts: { claude: { ready: false, says: '', sees: '', fix } }, onClose: noop, onStarted: noop }));
    expect(html).toContain(`role="status">${fix}</span>`);
    expect(html).toMatch(/disabled=""[^>]*>Start the guide</);
    expect(html).not.toContain('choose another tool');
  });

  it('offers a confirmed Claude subscription to the guide without treating Claude Code’s plan label as an account route', () => {
    const subscription = { id: 'subscription', label: 'Use my Claude subscription', note: 'Your Claude subscription pays for the agent\'s turns.', available: true };
    const evidence = { state: 'ready' as const, reportedPlan: 'max_20x', reason: 'Claude Code confirmed your Claude subscription. It reports “max_20x”.' };
    const offered = accounts(claudeRoute(null, false, subscription, evidence), codexRoute(null, false));
    expect(offered.claude).toMatchObject({ ready: false, choosable: true, says: 'your Claude subscription' });
    expect(offered.claude?.fix).toBe('Press Use my Claude subscription to run managed Claude agents and the guide on your subscription.');
    const current = guideAccount('claude', { claude: claudeRoute({ id: 'subscription', label: 'Your Claude subscription', fixed: false }, false, subscription, evidence) });
    expect(current).toMatchObject({ ready: true, says: 'your Claude subscription', ownSignIn: true });
    // The fixed record existed before the chooser. A later failed detection must not block it.
    expect(guideAccount('claude', { claude: claudeRoute({ id: null, label: 'Claude Max subscription', fixed: true }, false, { id: 'subscription', label: 'Use my Claude subscription', note: '', available: false, reason: 'Claude Code is not signed in. Sign in, then check again.' }, { state: 'signed-out', reason: 'Claude Code is not signed in. Sign in, then check again.' }) })).toMatchObject({ ready: true, says: 'your Claude Max subscription', ownSignIn: true });
    expect(guideAccount('claude', { claude: claudeRoute({ id: 'subscription', label: 'Claude Pro subscription', fixed: false }, false, subscription, { state: 'signed-out', reason: 'Claude Code is not signed in. Sign in, then check again.' }) })).toMatchObject({ ready: false, fix: 'Claude Code is not signed in. Sign in, then check again.' });
    expect(guideAccount('claude', { claude: claudeRoute({ id: 'subscription', label: 'Your Claude subscription', fixed: false }, false, subscription, evidence) })).toMatchObject({ ready: true, says: 'your Claude subscription' });
  });
  it('with several tools found, names the one it would start on and says the others are offered in the next step', () => {
    const d = detection([...RUNTIME_KEYS]);
    const html = text(band({ detection: d }));
    expect(html).toContain(`or one of ${RUNTIME_KEYS.length - 1} others in the next step`);
    expect(html).toContain('Start the guide on Claude…');
    expect(band({ detection: d })).not.toContain('role="radiogroup"');
  });
  it('with no tool found, says what to install and how for every runtime that can be the guide, the Local ones too, and offers Check again in place of Start', () => {
    const html = text(band({ detection: detection([]), choices: [] }));
    expect(html).toContain('None was found yet: install one with its maker’s installer (or set up a local model server), then click Check again. The list here says where each one comes from.');
    for (const k of ['claude', 'codex', 'antigravity', 'grok', 'opencode'] as const) expect(html).toContain(`${RUNTIME_SHORT[k]} ${GUIDE_RUNTIMES[k].get.from}${GUIDE_RUNTIMES[k].get.then ? `, then ${GUIDE_RUNTIMES[k].get.then}` : ''}`);
    expect(html).not.toMatch(/Cursor/);
    expect(html).toContain(`Local · Strata ${GUIDE_RUNTIMES['local-strata'].get.from}`);
    expect(html).toContain('Check again');
    expect(html).not.toContain('Start the guide');
  });
  it('while it reads, and once a guide runs (with why it cannot run now, as a signal)', () => {
    expect(text(band({ view: undefined }))).toContain('Reading…');
    const view: GuideView = { offered: true, steps: [], guide: { sessionId: 's1', runtime: 'local-hermes', access: 'standard', reach: 'bridge', startedAt: AT, greeting: 'Hello.', cannotRun: 'Local models is switched off on this install.' } };
    const html = band({ view });
    expect(text(html)).toContain('Your setup guide');
    expect(text(html)).toContain('Continue the conversation');
    expect(text(html)).toContain('End the guide');
    expect(html).toContain('class="sh-note sh-signal">Local models is switched off');
    expect(guideSays(undefined, view)).toBe('Your guide runs on Local · Hermes: its steps come to you as cards. Nothing is written until you confirm it.');
  });
  it('names the pending End recovery on the stuck guide card and offers the one safe way back to the separately confirmed start form', () => {
    const view: GuideView = { offered: true, steps: [], guide: { sessionId: 's1', runtime: 'antigravity', access: 'restricted', reach: 'bridge', startedAt: AT, greeting: 'Hello.', ending: true } };
    const html = text(band({ view }));
    expect(html).toContain('Ending is still in progress');
    expect(html).toContain('you can still see them and its conversation in Agents');
    expect(html).toContain('Its programs keep running');
    expect(html).toContain('Start a new guide');
    expect(html).not.toContain('End the guide');
  });
  it('draws nothing where it is not offered (the beginner’s view off, as on every setup from before)', () => {
    expect(band({ view: { offered: false, off: 'off', steps: [] } })).toBe('');
  });
});

describe('the conversation', () => {
  it('shows the failing send’s own diagnostic across runtimes, including a legacy refusal kept before a restart', () => {
    const action: ManagedAction = { id: 'send', key: 'key', digest: 'digest', sessionId: 'guide', generation: 'generation', kind: 'send', delivery: 'unknown', error: 'The service restarted.', createdAt: AT, updatedAt: AT };
    const custody = { actionId: action.id, state: 'released', submitted: false };
    const event = { actionId: action.id, sessionId: action.sessionId, generation: action.generation, kind: 'diagnostic' as const, text: 'invalid model selection: the selected model conflicts with the effort' };
    const events = [event, { ...event, text: 'unrelated timing', detail: { timing: {} } }, { ...event, actionId: 'other', text: 'wrong turn' }, { ...event, sessionId: 'other', text: 'wrong session' }, { ...event, generation: 'old', text: 'wrong generation' }];
    for (const runtime of RUNTIME_KEYS) {
      const status = guideReplyStatus(runtime, { execution: 'unknown' }, [action], custody, Date.parse(AT), events);
      expect(status).toBe(`No reply from ${RUNTIME_SHORT[runtime]}. The AI tool stopped before it accepted your message, so nothing was sent. Conversation notice: ${event.text} Your text is kept. To try again, end this guide and start a new one.`);
    }
    const stderr = { ...event, text: 'The runtime refused this option.', detail: { runtimeStderr: true } };
    expect(guideReplyStatus('codex', { execution: 'failed' }, [{ ...action, delivery: 'failed', error: 'Connection closed.' }], custody, Date.parse(AT), [stderr, event])).toContain('Connection closed. Last message from the AI tool: The runtime refused this option.');
    expect(guideReplyStatus('antigravity', { execution: 'unknown' }, [action], { ...custody, submitted: true }, Date.parse(AT), events)).not.toContain(event.text);
  });
  it('gives every runtime a bounded, truthful no-answer state and never says an unsubmitted message was delivered', () => {
    const action = (over: Partial<ManagedAction> = {}): ManagedAction => ({ id: 'a1', key: 'k1', digest: 'd', sessionId: 's1', kind: 'send', delivery: 'transmitting', createdAt: AT, updatedAt: AT, ...over });
    for (const runtime of ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local-hermes', 'local-strata'] as const) {
      expect(guideReplyStatus(runtime, { execution: 'starting', activeAction: 'a1' }, [action()], { actionId: 'a1', state: 'released', submitted: false }, Date.parse(AT))).toContain(`No reply from ${RUNTIME_SHORT[runtime]}. The AI tool stopped before it accepted your message, so nothing was sent.`);
      expect(guideReplyStatus(runtime, { execution: 'running', activeAction: 'a1' }, [action()], undefined, Date.parse(AT) + GUIDE_REPLY_WAIT_MS)).toContain(`Still waiting for a reply from ${RUNTIME_SHORT[runtime]}.`);
    }
    const later = Date.parse(AT) + GUIDE_REPLY_WAIT_MS, first = action({ id: 'prior' }), current = action({ delivery: 'pending' });
    const events = [{ actionId: first.id, kind: 'text' as const, text: 'An earlier reply.' }];
    expect(guideReplyStatus('codex', { execution: 'ready' }, [first, current], undefined, later, events)).toContain('Still waiting for a reply');
    const finished = action({ delivery: 'acknowledged', terminalResult: { state: 'finished' } });
    expect(guideReplyStatus('codex', { execution: 'finished' }, [finished], undefined, later, events)).toContain('finished without a written reply showing here');
    expect(guideReplyStatus('codex', { execution: 'finished' }, [finished], undefined, later, [{ actionId: finished.id, kind: 'text', text: 'Ready.' }])).toBeUndefined();
    expect(guideReplyStatus('codex', { execution: 'failed' }, [action({ delivery: 'failed', error: 'Runtime connection closed.' })], undefined)).toContain('Runtime connection closed. Your text is kept.');
    expect(guideReplyStatus('codex', { execution: 'failed', activeAction: 'a1' }, [action({ error: 'Codex stopped before it finished starting (exit code 1). It did not receive your message.' })], { actionId: 'a1', state: 'released', submitted: false })).toContain('Codex stopped before it finished starting (exit code 1). It did not receive your message. Your text is kept.');
  });
  it('says under the composer what the guide sees besides what you write: what was found on this PC, and in Standard Local what that mode reads', () => {
    expect(guideSees('restricted')).toBe('Only you send. The guide also sees what Lattice Aspect found on this PC: the names and folders of your projects, where your notes are, and which AI tools are signed in.');
    expect(guideSees('standard')).toBe(`${guideSees('restricted')} In Standard Local it can also read anything your Windows account can read.`);
    expect(guideSees('standard')).not.toMatch(/nothing else of yours/);
  });
});

describe('the start form, per runtime', () => {
  it('chooses between modes only where one reaches the app’s tools and another does not: none since Gemini in Project Restricted took them (2026-11-20)', () => {
    // both of Gemini's modes reach them now, so its guide starts in the narrower one, Project Restricted, with no choice
    expect(guideModes('antigravity', [])).toMatchObject({ choosable: false, modes: [{ access: 'restricted', reach: 'bridge' }, { access: 'standard', reach: 'bridge' }] });
    expect(guideModes('antigravity', ['restricted']).modes.map((m) => m.access)).toEqual(['standard']);
    expect(guideModes('codex', []).choosable).toBe(false);
    expect(guideModes('codex', ['restricted']).modes.map((m) => m.access)).toEqual(['standard']);
    for (const k of RUNTIME_KEYS) expect(guideModes(k, []).choosable, k).toBe(false);
  });
  it('shows each runtime’s scope from the same configuration the service makes: reviews only, its own folder where the runtime can hold it there', () => {
    for (const k of RUNTIME_KEYS) {
      const mode = GUIDE_RUNTIMES[k].modes[0]!, { backend } = backendOf(k);
      const summary = describeAccess({ provider: backend, config: guideConfig(k, mode, { model: 'm' }), cwd: 'its own empty folder' });
      expect(summary.role, k).toBe('review');
      if (mode.access === 'restricted') expect(summary.reads, k).toBe('folder'); else expect(summary.reads, k).not.toBe('folder');
    }
  });
  it('keeps an access read tied to its runtime and leaves a failed read actionable', () => {
    expect(accessReadIsCurrent(3, 3, 'codex', 'codex')).toBe(true);
    expect(accessReadIsCurrent(2, 3, 'codex', 'antigravity')).toBe(false);
    expect(guideAccessProblem('codex', undefined, 'Codex access measurement timed out.')).toBe('Codex access measurement timed out. Retry the access check.');
    expect(guideAccessProblem('codex', [{ provider: 'codex', mode: 'restricted', available: false, reason: 'Container unavailable.' }, { provider: 'codex', mode: 'standard', available: true }], '')).toBeUndefined();
  });
});

describe('a step card', () => {
  const step = (over: Partial<GuideStep>): GuideStep => ({ id: 'a1b2c3d4e5f60718', kind: 'vault-existing', state: 'proposed', at: AT, why: 'You keep notes there already.', folder: 'C:\\Users\\you\\Notes', writes: ['data/config.json: "vaultPath" becomes C:\\Users\\you\\Notes. The file is copied beside it first.', 'Nothing in C:\\Users\\you\\Notes is changed, moved or added.'], ...over });
  const card = (s: GuideStep) => renderToStaticMarkup(createElement(StepCard, { step: s, busy: false, onConfirm: noop, onDismiss: noop, onUndo: noop, onTeam: noop, onProject: noop }));
  it('waiting: says exactly what it writes and where, the guide’s reason as the guide’s, then Approve or Decline', () => {
    const html = text(card(step({})));
    expect(html).toContain('Use this folder for your notes');
    expect(html).toContain('waiting for you');
    expect(html).toContain('Your guide: You keep notes there already.');
    expect(html).toContain('What it writes, and where');
    expect(html).toContain('data/config.json: "vaultPath" becomes C:\\Users\\you\\Notes.');
    expect(html).toContain('Approve');
    expect(html).toContain('Decline');
    expect(html).not.toContain('Undo');
  });
  it('a starter or a shared team opens its form first; a shared file shows every text it carries', () => {
    expect(text(card(step({ kind: 'starter-project', starter: 'writing' })))).toContain('Open the starter’s form');
    const shared = text(card(step({ kind: 'import-file', share: { kind: 'team', name: 'Docs crew', says: ['Makes a project.'], shown: [{ label: 'Objective (every agent reads it)', text: 'Write the docs.', long: true }] } })));
    expect(shared).toContain('Open the team’s form');
    expect(shared).toContain('Every text in Docs crew');
    expect(shared).toContain('Write the docs.');
  });
  it('made: what it did, Undo while it can be taken back, why not when it cannot, and the team to open', () => {
    const done = text(card(step({ state: 'done', result: 'Saved. Lattice Aspect reads C:\\Users\\you\\Notes from its next start.', undo: { possible: true } })));
    expect(done).toContain('done');
    expect(done).toContain('Saved. Lattice Aspect reads');
    expect(done).toContain('Undo');
    const used = text(card(step({ kind: 'starter-project', state: 'done', result: 'Made it.', undo: { possible: false, why: 'An agent this step made has been used, so the step is not taken back.' }, made: { projectId: 'p1', team: { id: 't1', name: 'My web app', roomId: 'r1' } } })));
    expect(used).toContain('has been used');
    expect(used).toContain('Open the team');
    expect(used).not.toContain('Undo');
    const back = text(card(step({ state: 'undone', result: 'Taken back: data/config.json names no notes folder again.' })));
    expect(back).toContain('taken back');
    expect(back).not.toContain('Approve');
  });
  it('stands after the guide’s reply of the turn that proposed it, never past your next message', () => {
    const ev = (id: string, kind: 'user' | 'text', at: string) => ({ seq: 1, id, sessionId: 's', generation: 'g', kind, observedAt: at, text: id });
    const order = timeline([ev('you-1', 'user', '2026-11-11T12:00:01Z'), ev('reply-1', 'text', '2026-11-11T12:00:05Z'), ev('you-2', 'user', '2026-11-11T12:00:09Z')], [step({ id: 'card-1', at: '2026-11-11T12:00:03Z' })]).map((i) => i.msg?.id ?? i.step?.id);
    expect(order).toEqual(['you-1', 'reply-1', 'card-1', 'you-2']);
  });
  it('a starter made from a step reports what the step made', () => {
    const view: GuideView = { offered: true, steps: [step({ kind: 'starter-project', state: 'done', result: 'Made the folder.', made: { projectId: 'p1', team: { id: 't1', name: 'Team', roomId: 'r1' } } })] };
    expect(madeResult(view, 'a1b2c3d4e5f60718', { name: 'Team', folder: 'C:\\x' })).toMatchObject({ project: { id: 'p1' }, team: { id: 't1', roomId: 'r1' }, message: 'Made the folder.' });
  });
});
