import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The names sweep (2026-11-05, wave 5 P6, daily-use audit F8): these files named every session "Claude" or "Codex" with
 * a two-way ternary, so Gemini, Grok, Cursor and Local read as Codex. They now take providerName and sessionHome from
 * agents/capability.ts. A two-way label, or "Claude and Codex" for every runtime, must not come back here. The previous
 * interface's files (App.tsx, command/CommandView.tsx and its Dash cards, activity/AgentPanel.tsx) went with it on
 * 2026-11-10.
 */
const SWEPT = [
  'platform/Connections.tsx', 'projects/ProjectsView.tsx', 'workspaces/TopBar.tsx', 'workspaces/StatusBar.tsx',
  'activity/ProviderAvatar.tsx', 'canvas/TeamCanvas.tsx',
  'components/Dialogs.tsx', 'orchestration/confirm.ts', 'orchestration/HandoffDialog.tsx',
  // the thirteen labels P6 left for their owners, finished 2026-11-06, and the two six-way copies folded in with them
  'agents/AgentsView.tsx', 'agents/capability.ts', 'teams/permissions.tsx', 'teams/OrchestratorCard.tsx',
  'panels/registry.ts', 'activity/ActivityTrail.tsx', 'activity/overlay.ts',
  'workspaces/GettingStarted.tsx', 'canvas/model.ts', 'components/ui.tsx',
];
const BINARY = [
  /'Claude'\s*:\s*'Codex'/, /'Codex'\s*:\s*'Claude'/, /'Claude app'\s*:\s*'Codex app'/, /'Claude Code'\s*:\s*'Codex'/, /Claude and Codex/, /Claude or Codex/,
  // a session key read as "codex, else Claude" (overlay, DashProject) or a provider cast straight from the key
  /startsWith\('codex:'\)\s*\?/, /split\(':'\)\[0\]\s*as\s*AgentProvider/, /every running and recent Claude Code and Codex session/i, /Every Claude Code and Codex session/,
];
const root = path.resolve(__dirname, '..');

describe('one name for each runtime', () => {
  for (const file of SWEPT) {
    it(`${file} names runtimes through providerName`, () => {
      // comments may still explain history; code and labels may not
      const code = fs.readFileSync(path.join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const pattern of BINARY) expect(code, `${file}: ${pattern}`).not.toMatch(pattern);
    });
  }
});
