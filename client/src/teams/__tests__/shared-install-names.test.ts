import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRecipients } from '@shared/rooms';
import { runtimeLabel, runtimeOption, runtimeWithCallsign, setCrewNames } from '@shared/identity';
import { externalHandles } from '@shared/teams';
import { RuntimeOptions } from '../identity';

/** The page's half of the names fix (2026-10-31): what the forms and conversations say, with "remoteAgents" off and on. */
const src = path.resolve(__dirname, '../..');
const options = () => renderToStaticMarkup(createElement('select', null, createElement(RuntimeOptions, { providers: ['codex', 'claude', 'antigravity'] })));
const CREW = /\b(?:Aura|Orion|Nova|Polaris|Kepler|Odyssey|Nebula)\b/;

describe('names in the page', () => {
  afterEach(() => setCrewNames(false));

  it('runtime drop-downs show the runtime alone on a shared install', () => {
    setCrewNames(false);
    expect(options()).toBe('<select><option value="codex">Codex</option><option value="claude">Claude</option><option value="antigravity">Gemini</option></select>');
    expect(runtimeWithCallsign('claude')).toBe('Claude');
    expect(runtimeLabel('antigravity')).toBe('Gemini');
  });

  it('runtime drop-downs keep the callsign on the owner\'s install', () => {
    setCrewNames(true);
    expect(options()).toBe('<select><option value="codex">Codex · Kepler</option><option value="claude">Claude · Orion</option><option value="antigravity">Gemini · Nebula</option></select>');
    expect(runtimeOption('claude')).toBe('Claude · Orion');
    expect(runtimeWithCallsign('codex')).toBe('Codex (Kepler)');
    expect(runtimeLabel('antigravity')).toBe('Nebula');
  });

  it('@aura means nobody on a shared install, and Aura on the owner\'s', () => {
    const people = [{ id: 'a', handle: 'dev', paused: false }];
    setCrewNames(false);
    const shared = parseRecipients('@aura look', people, [], externalHandles());
    expect(shared.unknown).toEqual(['aura']);
    expect(shared.externalRecipients ?? []).toEqual([]);
    setCrewNames(true);
    const owner = parseRecipients('@aura look', people, [], externalHandles());
    expect(owner.unknown).toEqual([]);
    expect(owner.externalRecipients).toEqual(['aura']);
  });

  it('no form or message hard-codes a crew name', () => {
    for (const f of ['panels/ManagedPanels.tsx', 'panels/SharedConversationPanel.tsx', 'panels/TeamPanel.tsx', 'teams/OrchestratorCard.tsx', 'teams/permissions.tsx']) {
      const code = fs.readFileSync(path.join(src, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      // the note and label shown only when @aura was accepted, which needs the crew on
      const rest = f.endsWith('SharedConversationPanel.tsx') ? code.replace(/parsed\.externalRecipients\?\.includes\('aura'\) \?[^\n]*/, '').replace(/\(parsed\.externalRecipients \?\? \[\]\)\.map\(\(\) => 'Aura'\)/, '').replace(/parsed\.externalRecipients\?\.length \? `To \$\{\[[^\]]*'Aura'\][^\n]*/, '') : code;
      expect({ file: f, names: rest.match(new RegExp(CREW, 'g')) ?? [] }).toEqual({ file: f, names: [] });
    }
  });

  it('the picker of who leads a team lists only externalAgents()', () => {
    const code = fs.readFileSync(path.join(src, 'teams/OrchestratorCard.tsx'), 'utf8');
    // offered only while the MCP gateway module is on (upgrade plan 5.2)
    expect(code).toContain("(moduleOn('mcp-gateway') ? externalAgents() : []).map(");
    expect(code).not.toContain('Object.keys(EXTERNAL_AGENTS)');
  });

  it('the page takes the flag from the health route before it renders', () => {
    const store = fs.readFileSync(path.join(src, 'store.ts'), 'utf8');
    expect(store.indexOf('setCrewNames(health.remoteAgents === true)')).toBeGreaterThan(-1);
    expect(store.indexOf('setCrewNames(health.remoteAgents === true)')).toBeLessThan(store.indexOf('set({ ready: true, health'));
  });
});
