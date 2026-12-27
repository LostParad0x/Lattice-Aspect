import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const open = vi.hoisted(() => vi.fn());
vi.mock('../dock', async (original) => ({ ...(await original<object>()), dock: { open, createFromTemplate: vi.fn() } }));
import type { DispatchView } from '@shared/orchestration';
import type { RuntimeDetectionReport } from '@shared/runtime-contract';
import type { HealthInfo } from '../../api';
import { changesLine, describeEntry } from '../../orchestration/confirm';
import { openMemberChanges } from '../../swarm/changes';
import { VoiceDetails } from '../../voice/VoiceCall';
import { hermesShown } from '../../voice/VoiceSettings';
import { showAgent } from '../AgentStrip';
import { ToolsFound } from '../GettingStarted';
import { Projects, Retry, Threads } from '../Home';
import { serviceWords } from '../serviceWords';
import { useWorkspaces } from '../store';

/** The screens outside the chats say what a person needs in plain words (the owner, 2026-12-23). */
const noop = () => undefined;
beforeEach(() => open.mockClear());

describe('the guide\'s AI tools', () => {
  const report = (installed: string[]) => ({ checkedAt: '', freshUntil: '', runtimes: ['claude', 'codex', 'antigravity', 'grok', 'local-strata'].map((key) => ({ key, label: key, installed: installed.includes(key), where: 'not found on PATH' })) }) as unknown as RuntimeDetectionReport;
  const draw = (p: Partial<Parameters<typeof ToolsFound>[0]>) => renderToStaticMarkup(createElement(ToolsFound, { onRetry: noop, onOpenSetup: noop, ...p }));
  it('lists every AI tool the app looks for, not only Claude and Codex, and never a path', () => {
    const html = draw({ detection: report(['grok']) });
    expect(html.match(/<li>/g)).toHaveLength(4);
    expect(html).toMatch(/grok: found/);
    expect(html).toMatch(/Gemini: not installed/);
    expect(html).not.toMatch(/PATH|Coming soon|local-strata/);
    expect(html).not.toContain('Open Set up');
  });
  it('offers Set up when none is installed, and a retry when the check failed', () => {
    expect(draw({ detection: report([]) })).toContain('Open Set up');
    expect(draw({ error: 'HTTP 500' })).toMatch(/Couldn’t check your AI tools\. <button[^>]*>Try again/);
  });
});

describe('Home\'s sections', () => {
  const view = { ready: true, members: [], total: 0, working: 0, waiting: 0, names: new Map<string, string>() };
  it('with nothing running, says so and offers to start an agent', () => {
    const html = renderToStaticMarkup(createElement(Threads, { view }));
    expect(html).toMatch(/Nothing running yet\. <button[^>]*>Start an agent<\/button>/);
    expect(html).not.toMatch(/as of|not read|only watches/);
  });
  it('names a failed read only when one failed, with a retry', () => {
    expect(renderToStaticMarkup(createElement(Threads, { view: { ...view, ready: false, error: 'HTTP 500' } }))).toMatch(/Couldn’t load\. <button[^>]*>Try again/);
    expect(renderToStaticMarkup(createElement(Projects, { rows: [], error: 'HTTP 500', now: 0 }))).toMatch(/Couldn’t load\. <button[^>]*>Try again/);
    expect(renderToStaticMarkup(createElement(Projects, { data: { checkedAt: '2026-12-23T14:05:00.000Z', days: 30, quiet: 0 }, rows: [], now: 0 }))).not.toMatch(/as of|Couldn’t/);
  });
  it('its button runs the refresh it was given', () => {
    const on = vi.fn(), el = Retry({ error: 'x', on });
    const button = (el.props as { children: unknown[] }).children.find((c): c is { type: string; props: { onClick: () => void } } => (c as { type?: string })?.type === 'button')!;
    button.props.onClick();
    expect(on).toHaveBeenCalledOnce();
  });
});

describe('the service\'s line', () => {
  const health = (vault: Partial<HealthInfo['vault']>) => ({ ok: true, vault: { available: false, ...vault } }) as Parameters<typeof serviceWords>[0];
  it('says nothing about a notes folder nobody chose, and names a chosen one that can\'t be read', () => {
    expect(serviceWords(health({ named: false }))).toEqual({ online: true, text: 'Local service online' });
    expect(serviceWords(health({ named: true })).text).toContain('your notes folder can’t be read');
    expect(serviceWords(health({ named: true, available: true })).text).toBe('Local service online');
    expect(serviceWords(health({ named: true }), 'down')).toEqual({ online: false, text: 'Local service not answering' });
    expect(serviceWords(undefined).online).toBe(false);
  });
});

describe('voice without Hermes', () => {
  const status = (hermes: boolean | undefined, keyState: string) => ({ worker: { hermes }, hermes: { keyState } }) as unknown as Parameters<typeof hermesShown>[0];
  it('hides the Hermes fields until Hermes is found, and never hides a saved key', () => {
    expect(hermesShown(status(false, 'none'))).toBe(false);
    expect(hermesShown(status(true, 'none'))).toBe(true);
    expect(hermesShown(status(false, 'saved'))).toBe(true);
    expect(hermesShown(status(undefined, 'none')), 'an older service does not say').toBe(true);
  });
  it('keeps the exact reason folded under Details', () => {
    expect(renderToStaticMarkup(createElement(VoiceDetails, { lines: ['python.exe was not found.'] }))).toMatch(/^<details[^>]*><summary>Details<\/summary><p>python\.exe was not found\.<\/p><\/details>$/);
    expect(renderToStaticMarkup(createElement(VoiceDetails, {}))).toBe('');
  });
});

describe('what a click opens', () => {
  it('a teammate\'s card selects the teammate and opens its own conversation, the second time too', () => {
    const setTeamFocus = vi.fn();
    useWorkspaces.setState({ setTeamFocus });
    const m = { kind: 'teammate' as const, id: 'p1', sessionKey: 'managed:ms_1', name: 'Builder' };
    showAgent(m, 'team_1');
    showAgent(m, 'team_1');
    expect(setTeamFocus.mock.calls).toEqual([['team_1', 'p1'], ['team_1', 'p1']]);
    expect(open.mock.calls).toEqual([['conversation', { sessionKey: 'managed:ms_1', title: 'Builder' }], ['conversation', { sessionKey: 'managed:ms_1', title: 'Builder' }]]);
  });
  it('See changes on a swarm agent opens its conversation with its changes, and says when it can\'t', () => {
    const sessions = [{ id: 'ms_1', key: 'managed:ms_1', title: 'Builder 1' }] as Parameters<typeof openMemberChanges>[1];
    expect(openMemberChanges({ sessionId: 'ms_1' }, sessions, 'panel_9')).toBe(true);
    expect(open).toHaveBeenCalledWith('conversation', { sessionKey: 'managed:ms_1', title: 'Builder 1', work: 'open' }, { position: { referencePanel: 'panel_9', direction: 'within' } });
    expect(openMemberChanges({ sessionId: 'ms_gone' }, sessions, 'panel_9')).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  });
});

describe('the handoff confirmation', () => {
  const rec = (refs?: DispatchView['refs']) => ({ kind: 'handoff', text: 'Handoff\nCarry on with the menus.', route: 'continue', origin: 'agent-assisted', permissions: 'read-only', writeCapable: false, source: { label: 'Menu work', key: 'claude:1' }, target: { key: 'codex:2', provider: 'codex', title: 'Builder' }, refs }) as unknown as DispatchView;
  it('says how many unsaved changes it mentions, and when some could not be checked', () => {
    expect(changesLine(rec({ dirty: 3, observedAt: '' }))).toBe('It mentions 3 files with changes that aren’t committed yet.');
    expect(changesLine(rec({ dirty: 1, omittedFiles: 1, observedAt: '' }))).toBe('It mentions 1 file with changes that aren’t committed yet. Not every one could be checked in full.');
    expect(changesLine(rec({ dirty: 0, observedAt: '' }))).toBe('The project has no unsaved changes.');
    expect(changesLine(rec())).toMatch(/couldn’t be read/);
  });
  it('folds who gets it, what that agent may do and the whole message, with no ids or scan limits', () => {
    const text = describeEntry(rec({ dirty: 3, observedAt: '' }));
    for (const s of ['from Menu work.', 'What that agent may do: read-only.', 'The whole message:\nHandoff\nCarry on with the menus.']) expect(text).toContain(s);
    expect(text).not.toMatch(/evidence|qualified|dirty|Bounds|codex:2|claude:1/i);
  });
});
