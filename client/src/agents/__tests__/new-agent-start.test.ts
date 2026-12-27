import { afterEach, describe, expect, it } from 'vitest';
import { setCrewNames } from '@shared/identity';
import type { RuntimeCatalog } from '@shared/unified';
import { nebulaRulesBlock, newAgentStart, readNewAgentLast, realTurnLine, rememberNewAgent, runtimeChoice } from '../capability';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';

/** New agent tells the truth and starts where the owner works (wave 5 P3, 2026-11-05). */
it('uses form order only when no provider was chosen', () => {
  const input = { runtimes: ['claude', 'codex', 'local'] as const, installed: ['codex', 'claude'] };
  expect(newAgentStart(input).provider).toBe('claude');
  expect(newAgentStart({ ...input, installed: ['codex'] }).provider).toBe('codex');
  expect(newAgentStart({ ...input, installed: ['local-hermes'] })).toMatchObject({ provider: 'local', localRuntime: 'hermes' });
  expect(newAgentStart({ ...input, installed: [], last: { provider: 'claude' } }).provider).toBe('claude');
  expect(newAgentStart({ ...input, provider: 'codex' }).provider).toBe('codex');
});

const memory = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
const cap = (state: RuntimeCatalog['capabilities'][string]['state']) => ({ state, version: 'v', scope: 's', observedAt: '2026-11-05T00:00:00Z', detail: 'd' });

describe('the runtime toggle names a runtime as conversations do', () => {
  afterEach(() => setCrewNames(false));
  it('reads "Grok · Vega" with the crew on and "Grok" without it; Local stays Local', () => {
    setCrewNames(true);
    expect(runtimeChoice('grok')).toBe('Grok · Vega');
    expect(runtimeChoice('antigravity')).toBe('Gemini · Nebula');
    expect(runtimeChoice('cursor')).toBe('Cursor (removed)');
    expect(runtimeChoice('local')).toBe('Local');
    setCrewNames(false);
    expect(runtimeChoice('grok')).toBe('Grok');
  });
});

describe('where the form starts', () => {
  const projects = [{ id: 'p1' }, { id: 'p2' }];
  it('keeps a deliberate scratch choice when reopening a project workspace', () => {
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, projectId: '', workspaceProject: 'p1', last: { provider: 'claude', projectId: 'p2' }, projects }).projectId).toBe('');
  });
  it('opens on the last runtime and project used when nothing is asked for and the workspace has no project', () => {
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, last: { provider: 'grok', projectId: 'p2' }, projects })).toEqual({ provider: 'grok', projectId: 'p2' });
  });
  it('prefers the workspace’s project over the last one, and an asked-for project over both', () => {
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, workspaceProject: 'p1', last: { provider: 'grok', projectId: 'p2' }, projects }).projectId).toBe('p1');
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, projectId: 'p2', workspaceProject: 'p1', projects }).projectId).toBe('p2');
  });
  it('drops a remembered project that is no longer offered, and keeps it while the list is unknown', () => {
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, last: { provider: 'claude', projectId: 'gone' }, projects }).projectId).toBe('');
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, last: { provider: 'claude', projectId: 'p9' } }).projectId).toBe('p9');
  });
  it('an asked-for runtime wins over the last one; with neither it opens on Codex in the scratch folder as before', () => {
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: 'cursor', last: { provider: 'grok' } }).provider).toBe('cursor');
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: 'nonsense', last: { provider: 'grok' } }).provider).toBe('grok');
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES })).toEqual({ provider: 'codex', projectId: '' });
  });
  it('keeps the Local sub-runtime used last, only when Local was not asked for', () => {
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, last: { provider: 'local', localRuntime: 'hermes' } })).toMatchObject({ provider: 'local', localRuntime: 'hermes' });
    expect(newAgentStart({ runtimes: MANAGED_RUNTIMES, provider: 'local', last: { provider: 'local', localRuntime: 'hermes' } }).localRuntime).toBeUndefined();
  });
  it('remembers the last start and ignores anything stored that is not a runtime', () => {
    const s = memory();
    expect(readNewAgentLast(MANAGED_RUNTIMES, s)).toBeUndefined();
    rememberNewAgent({ provider: 'antigravity', projectId: 'p1' }, s);
    expect(readNewAgentLast(MANAGED_RUNTIMES, s)).toEqual({ provider: 'antigravity', projectId: 'p1' });
    s.setItem('agentic-os:new-agent-last', '{"provider":"evil","projectId":"p1"}');
    expect(readNewAgentLast(MANAGED_RUNTIMES, s)).toBeUndefined();
    s.setItem('agentic-os:new-agent-last', 'not json');
    expect(readNewAgentLast(MANAGED_RUNTIMES, s)).toBeUndefined();
    const refusing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(readNewAgentLast(MANAGED_RUNTIMES, refusing)).toBeUndefined();
    expect(() => rememberNewAgent({ provider: 'claude' }, refusing)).not.toThrow();
  });
});

describe('Nebula’s rules stop Start until they are added', () => {
  it('says which rules are missing, or the problem the button cannot fix, and nothing once they are in place', () => {
    expect(nebulaRulesBlock({ ok: false, missing: ['command(*)', 'mcp(*)'], problems: [] })).toBe('its block rules (command(*), mcp(*)) are missing from your Gemini settings.');
    expect(nebulaRulesBlock({ ok: false, missing: [], problems: ['Plugins are installed.'] })).toBe('Plugins are installed.');
    expect(nebulaRulesBlock({ ok: true, missing: [], problems: [] })).toBeUndefined();
    expect(nebulaRulesBlock(undefined)).toBeUndefined();
  });
});

describe('the faint line under Start', () => {
  const tested = { create: cap('fixture-tested'), stream: cap('fixture-tested'), shell: cap('unsupported') };
  it('shows when every proven capability is fixture-tested and no real turn is recorded', () => {
    expect(realTurnLine({ provider: 'grok', capabilities: tested, reportLoaded: true })).toMatch(/^You haven't used this AI tool on this PC yet\./);
  });
  it('stays away once a real turn is recorded, while the report loads, and when anything is live-verified', () => {
    expect(realTurnLine({ provider: 'grok', capabilities: tested, reportLoaded: true, realTurn: { at: '2026-11-04T10:00:00Z', agents: 1 } })).toBeUndefined();
    expect(realTurnLine({ provider: 'grok', capabilities: tested, reportLoaded: false })).toBeUndefined();
    expect(realTurnLine({ provider: 'grok', capabilities: { ...tested, create: cap('live-verified') }, reportLoaded: true })).toBeUndefined();
    expect(realTurnLine({ provider: 'grok', capabilities: undefined, reportLoaded: true })).toBeUndefined();
  });
  it('reads Hermes from its own capability and Strata from the rest', () => {
    const local = { create: cap('fixture-tested'), hermes: cap('live-verified') };
    expect(realTurnLine({ provider: 'local', localRuntime: 'hermes', capabilities: local, reportLoaded: true })).toBeUndefined();
    expect(realTurnLine({ provider: 'local', localRuntime: 'strata', capabilities: local, reportLoaded: true })).toBeDefined();
  });
});
