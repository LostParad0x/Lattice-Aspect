import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setCrewNames } from '@shared/identity';
import { DELEGATE_RUNTIMES, ORCHESTRATOR_RUNTIMES, TEAM_RUNTIMES, teamRuntimeLimit } from '@shared/teams';
import { RuntimeOptions } from '../identity';
import { ExternalLeadNote, RuntimeLimit } from '../runtime-limit';

/** Teams of every runtime (2026-11-06): the forms offer all six runtimes, the scope editor the same list, and every runtime
 * that reaches Agentic OS's tools may lead (package 3.3: all but Cursor). The forms are wired to the shared lists, so the
 * server and the page cannot drift apart. */
const src = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');
const options = (providers: readonly Parameters<typeof RuntimeOptions>[0]['providers'][number][]) => renderToStaticMarkup(createElement('select', null, createElement(RuntimeOptions, { providers })));

describe('team runtimes in the page', () => {
  afterEach(() => setCrewNames(false));

  it('the create and add-teammate forms list every team runtime, including OpenCode', () => {
    setCrewNames(false);
    expect(options(TEAM_RUNTIMES)).toBe('<select><option value="codex">Codex</option><option value="claude">Claude</option><option value="antigravity">Gemini</option><option value="grok">Grok</option><option value="opencode">OpenCode</option><option value="local">Local</option></select>');
    setCrewNames(true);
    expect(options(TEAM_RUNTIMES)).toContain('<option value="grok">Grok · Vega</option>');
    const panel = read('panels/TeamPanel.tsx');
    // the list less Local while the Local models module is off (upgrade plan 5.2, client/src/modules.ts offeredRuntimes)
    expect(panel.match(/<RuntimeOptions providers=\{offeredRuntimes\(TEAM_RUNTIMES\)\} \/>/g)).toHaveLength(2);
    expect(panel).not.toMatch(/RuntimeOptions providers=\{\[/);
    // the shared conversation's form offers the same team runtimes (2026-11-08: it offered Claude and Codex only)
    const room = read('panels/SharedConversationPanel.tsx');
    expect(room.match(/<RuntimeOptions providers=\{offeredRuntimes\(TEAM_RUNTIMES\)\} \/>/g)).toHaveLength(1);
    expect(room).not.toMatch(/RuntimeOptions providers=\{\[/);
    for (const form of [panel, room]) { expect(form).toContain('<RuntimeLimit provider='); expect(form).toContain('<ExternalLeadNote />'); }
  });

  it('Aura and Nova are named under the teammate forms as Orchestrators only, and only with the owner\'s remote agents', () => {
    setCrewNames(false);
    expect(renderToStaticMarkup(createElement(ExternalLeadNote))).toBe('');
    setCrewNames(true);
    expect(renderToStaticMarkup(createElement(ExternalLeadNote))).toBe('<p class="faint team-runtime-limit">Aura (ChatGPT) and Nova (Grok Bot) are not teammates: either can lead a team as its Orchestrator, through the MCP gateway, from the team&#x27;s Orchestrator card.</p>');
    expect(renderToStaticMarkup(createElement(RuntimeLimit, { provider: 'antigravity', model: '', access: 'standard' }))).toContain('Gemini in Standard Local runs as you with no sandbox');
    expect(renderToStaticMarkup(createElement(RuntimeLimit, { provider: 'local', model: 'hermes:qwen' }))).toContain('Local · Hermes runs as you');
    expect(renderToStaticMarkup(createElement(RuntimeLimit, { provider: 'codex', model: '' }))).toBe('');
  });

  it('the scope editor offers every runtime an Orchestrator may create on, and every runtime may lead (package 3.3; Cursor since 2026-11-20)', () => {
    expect(DELEGATE_RUNTIMES).toEqual(TEAM_RUNTIMES);
    expect(ORCHESTRATOR_RUNTIMES).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    const card = read('teams/OrchestratorCard.tsx');
    expect(card).toContain('offeredRuntimes(DELEGATE_RUNTIMES).map(p =>');
    // the list less Local while the Local models module is off, in the choice and in the "Who leads" line (review of 3.3)
    expect(card).toContain('<RuntimeOptions providers={offeredRuntimes(ORCHESTRATOR_RUNTIMES)} />');
    expect(card).toContain('runtimeList(offeredRuntimes(ORCHESTRATOR_RUNTIMES))');
    expect(card).not.toMatch(/providers=\{ORCHESTRATOR_RUNTIMES\}|runtimeList\(ORCHESTRATOR_RUNTIMES\)/);
    // what keeps a new Orchestrator from writing project files is said for the runtime chosen, never as one claim for all
    expect(card).toContain('leadWrites(provider, { ...leadConfig, approvals: perm.approvals })');
    expect(card).not.toContain('It cannot write project files, change its own permissions');
    expect(card).not.toMatch(/const ORCHESTRATOR_RUNTIMES/);
  });

  it('each new runtime has its one-line team limit; Claude and Codex have none', () => {
    expect(teamRuntimeLimit('claude')).toBeUndefined();
    expect(teamRuntimeLimit('codex')).toBeUndefined();
    expect(teamRuntimeLimit('grok')).toMatch(/Standard Local only on Windows/);
    expect(teamRuntimeLimit('cursor')).toBe('Cursor (removed)');
    expect(teamRuntimeLimit('local')).toMatch(/^Local · Strata in Project Restricted has only Lattice Aspect's file tools in its folder and no shell/);
    expect(teamRuntimeLimit('local', { access: 'standard' })).toMatch(/^Local · Strata in Standard Local has Lattice Aspect's file tools and, in a role that writes or set to Trusted \(any role\), its command tool/);
    expect(teamRuntimeLimit('local', { localRuntime: 'hermes' })).toMatch(/^Local · Hermes runs as you in Standard Local/);
    // who may lead, said on the card in each runtime's terms (package 3.3)
    expect(teamRuntimeLimit('antigravity')).toMatch(/no MCP server but Lattice Aspect's own tool bridge.*may lead through the tool bridge \(not yet seen in a real turn\)\.$/);
    for (const [p, c] of [['grok', {}], ['antigravity', { access: 'standard' }], ['local', { localRuntime: 'hermes' }]] as const) expect(teamRuntimeLimit(p, c)).toMatch(/may lead through the tool bridge \(not yet seen in a real turn\)\.$/);
    expect(teamRuntimeLimit('local')).toMatch(/may lead \(Lattice Aspect runs its every tool call\)\.$/);
    expect(teamRuntimeLimit('antigravity')).toMatch(/^Gemini in Project Restricted has no shell or web tools and no MCP server but Lattice Aspect's own tool bridge/);
    expect(teamRuntimeLimit('antigravity', { access: 'standard' })).toMatch(/^Gemini in Standard Local runs as you with no sandbox/);
  });
});
