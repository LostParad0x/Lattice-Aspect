import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ACTION_BY_NAME, NOT_BY_VOICE, PANELS, panelSaid } from '../voice/actions.js';
import { PANEL_WORDS, parseTier0 } from '../voice/tier0.js';
import { handoffGuide, interpreterGuide } from '../voice/router.js';

/**
 * The tools the voice can open (2026-11-23): a real-model check of the local brain found open_panel could not open Local
 * models or Image and video, because its list was kept by hand and stopped at fourteen. It is now the Panel Library's own
 * list, less a few named panels; this file fails when the library gains a panel the voice can neither open nor names as
 * left out, and checks the words Tier 0 and the router take for the newer panels.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const registry = fs.readFileSync(path.join(here, '..', '..', 'client', 'src', 'panels', 'registry.ts'), 'utf8');
const types = new Set([...registry.matchAll(/^\s*(?:\{ )?type: '([a-z-]+)'/gm)].map((m) => m[1]!));
for (const v of /\.\.\.\(\[([^\]]+)\] as const\)\.map\(\(view\)/.exec(registry)![1]!.matchAll(/'([a-z]+)'/g)) types.add(`managed-${v[1]}`);
types.delete('unavailable');

describe('open_panel', () => {
  it('names every panel of the Panel Library, apart from the ones it leaves out on purpose', () => {
    for (const t of types) expect([t, PANELS.includes(t) || NOT_BY_VOICE.has(t)]).toEqual([t, true]);
    for (const t of NOT_BY_VOICE) expect([t, types.has(t)]).toEqual([t, true]);
    for (const t of PANELS) expect([t, types.has(t)]).toEqual([t, true]);
    expect(PANELS).toEqual(expect.arrayContaining(['local-models', 'local-media', 'issues', 'releases', 'shared-projects', 'usage', 'theme-studio', 'vault-changes', 'projects', 'conversation', 'voice']));
    // the terminal starts a shell; the rest show one agent's, team's or task's own record and open empty without it
    expect(PANELS).not.toContain('terminal');
    const def = ACTION_BY_NAME.get('open_panel')!;
    expect((def.parameters as { properties: { panel: { enum: string[] } } }).properties.panel.enum).toEqual([...PANELS]);
    expect(def.args.safeParse({ panel: 'local-models' }).success).toBe(true);
    expect(def.args.safeParse({ panel: 'terminal' }).success).toBe(false);
    expect(panelSaid('local-media')).toBe('Image and video');
    expect(panelSaid('shared-projects')).toBe('shared projects');
  });

  it('Tier 0 takes the words for the newer panels, and every panel word names a panel the voice can open', () => {
    const open = (said: string) => parseTier0(said, { pending: false });
    expect(open('open the local models panel')).toEqual({ kind: 'action', action: 'open_panel', args: { panel: 'local-models' } });
    expect(open('Open the Local models panel for me.')).toEqual({ kind: 'action', action: 'open_panel', args: { panel: 'local-models' } });
    expect(open('show me image and video')).toEqual({ kind: 'action', action: 'open_panel', args: { panel: 'local-media' } });
    expect(open('open creative studio')).toEqual({ kind: 'action', action: 'open_panel', args: { panel: 'local-media' } });
    expect(open('go to issues')).toEqual({ kind: 'action', action: 'open_panel', args: { panel: 'issues' } });
    expect(open('open knowledge')).toEqual({ kind: 'action', action: 'open_panel', args: { panel: 'memory' } });
    for (const [word, panel] of Object.entries(PANEL_WORDS)) expect([word, PANELS.includes(panel)]).toEqual([word, true]);
  });

  it('GPT-Live\'s handoff guide and the interpreter list the panels; the interpreter says which names the owner uses for the newer ones', () => {
    expect(handoffGuide(() => true)).toContain('local-models|local-media');
    const guide = interpreterGuide(() => true);
    expect(guide).toContain('local-models|local-media');
    expect(guide).toMatch(/"Image and video" or "Creative Studio" is open_panel \{"panel":"local-media"\}/);
  });
});
