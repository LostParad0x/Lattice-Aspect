import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentSummary } from '@shared/types';
import type { TeamSnapshot } from '@shared/teams';
import { buildCrew, buildTeamCrew, crewHeader, crewWords, foldFinished, FINISHED_FOLD_MS, type Session } from '../crew';
import { PANEL_TYPES } from '../../panels/registry';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const DAY = 60 * 24;

function seen(id: string, state: AgentSummary['state'], min: number, extra: Partial<AgentSummary> = {}): AgentSummary {
  return { key: `claude:${id}`, provider: 'claude', sessionId: id, title: `Session ${id}`, origin: 'claude-desktop', state, stateSource: 'claude-cli', lastActivityAt: ago(min), startedAt: ago(min + 60), projectId: 'p1', send: [], canOpenTerminal: false, ...extra } as AgentSummary;
}
function managed(id: string, execution: string, min: number): Session {
  return { id, key: `codex:${id}`, provider: 'codex', title: `Agent ${id}`, projectId: 'p1', execution, updatedAt: ago(min), config: { model: 'gpt-6' }, binding: {} } as unknown as Session;
}
const panel = () => fs.readFileSync(path.resolve(__dirname, '../../panels/AgentsPanel.tsx'), 'utf8');

describe('one "open" (wave 5, daily-use audit F5)', () => {
  it('counts the Agents header from the same crew and words as the top bar', () => {
    // the audit's reading: 1 working, 15 idle in the last day, one managed agent changed this week, 11 finished ones
    const agents = [seen('w', 'working', 0), ...Array.from({ length: 15 }, (_, i) => seen(`i${i}`, 'idle', 30 + i))];
    const sessions = [managed('m1', 'idle', DAY * 2), ...Array.from({ length: 11 }, (_, i) => managed(`f${i}`, 'finished', DAY * 10 + i))];
    const crew = buildCrew({ agents, sessions, now: NOW });
    const top = crewWords({ ...crew, scope: 'all' });
    const header = crewHeader(crew, 15);
    expect(top.label).toBe('1 working · 17 open');
    expect(header).toEqual({ working: '1 working', open: '17 open', idle: undefined, needs: undefined });
    // the same number, in the same word, on both surfaces
    expect(top.label).toContain(header.open!);
  });

  it('says "N idle" when nothing is open, never "open" for another count', () => {
    const crew = buildCrew({ agents: Array.from({ length: 15 }, (_, i) => seen(`old${i}`, 'idle', DAY * 3 + i)), sessions: [], now: NOW });
    expect(crew.total).toBe(0);
    expect(crewWords({ ...crew, scope: 'all' }).label).toBe('No sessions open');
    expect(crewHeader(crew, 15)).toEqual({ working: undefined, open: undefined, idle: '15 idle', needs: undefined });
    expect(crewHeader(crew, 0)).toEqual({ working: undefined, open: undefined, idle: undefined, needs: undefined });
  });

  it('names who needs you in the header as the top bar does', () => {
    const crew = buildCrew({ agents: [], sessions: [managed('a', 'awaiting-approval', 1)], now: NOW });
    expect(crewHeader(crew, 0).needs).toBe(crewWords({ ...crew, scope: 'all' }).needs);
    expect(crewHeader(crew, 0).needs).toBe('1 needs you');
  });

  it('builds the header from the crew in the panel, not from idle sessions alone', () => {
    const src = panel();
    expect(src).toContain('crewHeader(buildCrew(');
    expect(src).not.toMatch(/\{counts\.open\} open/);
  });
});

describe('Finished folds rows older than a week (wave 5)', () => {
  it('keeps the last week in view and folds the rest, in order', () => {
    const rows = [seen('a', 'ended', 60), seen('b', 'ended', DAY * 6), seen('c', 'ended', DAY * 8), seen('d', 'ended', DAY * 30), seen('e', 'ended', 0, { lastActivityAt: undefined })];
    const { recent, older } = foldFinished(rows, NOW);
    expect(recent.map((r) => r.sessionId)).toEqual(['a', 'b']);
    expect(older.map((r) => r.sessionId)).toEqual(['c', 'd', 'e']);
    expect(FINISHED_FOLD_MS).toBe(7 * 24 * 3_600_000);
  });

  it('is wired into the Finished group behind an "N older" row that expands', () => {
    const src = panel();
    expect(src).toContain("g.key === 'ended' ? foldFinished(g.items, now)");
    expect(src).toMatch(/aria-expanded=\{showOlder\}[\s\S]*\{fold\.older\.length\} older/);
  });
});

describe('the provider filter knows every runtime (wave 5)', () => {
  it('offers Grok, OpenCode and Local beside Claude, Codex and Gemini', () => {
    const options = [...panel().matchAll(/<option value="([a-z]+)">([^<]+)<\/option>/g)].map((m) => [m[1], m[2]]);
    expect(options).toEqual([['all', 'All providers'], ['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Gemini'], ['grok', 'Grok'], ['opencode', 'OpenCode'], ['local', 'Local']]);
  });

  it('keeps an OpenCode filter and managed session key when a workspace is restored', () => {
    const agents = PANEL_TYPES.find((t) => t.type === 'agents')!;
    const conversation = PANEL_TYPES.find((t) => t.type === 'conversation')!;
    const key = 'opencode:0123456789abcdef0123456789abcdef';
    expect(agents.parse({ provider: 'opencode' })).toEqual({ provider: 'opencode' });
    expect(conversation.parse({ sessionKey: key })).toEqual({ sessionKey: key });
  });
});

describe('one count on a team-bound workspace (2026-11-06)', () => {
  // a teammate: its managed session (sessionId) and the execution the server copies from it
  const mate = (id: string, state: string, execution: string, provider = 'codex', extra: object = {}) => ({ id, handle: id, role: 'builder', sessionId: `s-${id}`, provider, joinedAt: ago(DAY * 30), color: 0, title: id, model: 'gpt-6', execution, state, detail: '', pendingRequests: 0, available: true, cwd: 'C:/p', access: 'write', reads: 'folder', ...extra });
  const team = { team: { id: 't1', projectId: 'p1' }, participants: [mate('w', 'working', 'running'), mate('a', 'waiting-approval', 'awaiting-approval', 'claude'), mate('r', 'available', 'idle'), mate('stale', 'available', 'idle'), mate('gone', 'available', 'idle'), mate('x', 'removed', 'idle', 'codex', { removedAt: ago(5) })], tasks: [] } as unknown as TeamSnapshot;
  // r changed yesterday; stale has been untouched for ten days; gone's session is archived (not in the managed list)
  const sessions = [managed('s-w', 'running', 1), managed('s-a', 'awaiting-approval', 2), managed('s-r', 'idle', DAY), managed('s-stale', 'idle', DAY * 10), managed('s-x', 'idle', 5)];

  it('counts only teammates with a live session as open, and both surfaces say the same', () => {
    const crew = buildTeamCrew({ team, sessions, now: NOW });
    // every teammate on the team is shown; the removed one is not
    expect(crew.members.map((m) => m.id)).toEqual(['w', 'a', 'r', 'stale', 'gone']);
    expect(crew.open.map((m) => m.id)).toEqual(['w', 'a', 'r']);
    const top = crewWords({ ...crew, scope: 'team' });
    const header = crewHeader(crew, 0);
    expect(top).toEqual({ label: '1 working · 3 open', needs: '1 needs you' });
    expect(header).toEqual({ working: '1 working', open: '3 open', idle: undefined, needs: '1 needs you' });
    expect(top.label).toContain(header.open!);
  });

  it('counts teammates in a turn before the managed list loads, and narrows by provider', () => {
    expect(buildTeamCrew({ team, now: NOW }).total).toBe(2);
    const claude = buildTeamCrew({ team, sessions, now: NOW, provider: 'claude' });
    expect(claude.members.map((m) => m.id)).toEqual(['a']);
    expect(crewHeader(claude, 0)).toEqual({ working: undefined, open: '1 open', idle: undefined, needs: '1 needs you' });
  });

  it('is what the top bar and the Agents header both read', () => {
    const crewSrc = fs.readFileSync(path.resolve(__dirname, '../crew.ts'), 'utf8');
    const topSrc = fs.readFileSync(path.resolve(__dirname, '../TopBar.tsx'), 'utf8');
    expect(crewSrc).toContain('buildTeamCrew({ team, sessions: status?.sessions })');
    expect(panel()).toContain('crewHeader(buildTeamCrew({ team, sessions: status?.sessions');
    // the top bar's count no longer counts a team's participants by itself
    const exec = topSrc.slice(topSrc.indexOf('function ExecutionState'), topSrc.indexOf('function SaveChip'));
    expect(exec).not.toContain('participants');
    expect(exec).toContain('crewWords(crew)');
  });
});
