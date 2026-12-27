import { CodexV3Driver as Driver, type CodexDriverOptions } from '../drivers/codex-driver.js';
import type { CodexSetupReader } from '../drivers/codex-tools.js';

// Test-only replacement for the separate read-only discovery binary. The driver still applies and verifies every policy.
export const fixtureSetup: CodexSetupReader = async (_cwd, grants) => ({
  disabled: { skills: ['personal'], mcp: [], plugins: [], pluginSkills: [] },
  catalog: grants.includes('subagents') ? undefined : 'fixture-catalog.json',
  invalidate: () => undefined,
});

export function fixtureInventory(method: string, params: any) {
  if (method === 'model/list') return { data: ['gpt-5.4', 'gpt-5-codex', 'gpt-5', 'gpt-5-mini', 'standin'].map(model => ({
    id: model, model, inputModalities: ['text', 'image'], supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })),
  })) };
  if (method === 'hooks/list') return { data: [{ cwd: params.cwds[0], hooks: [], errors: [], warnings: [] }] };
  if (method === 'skills/list') return { data: [{ cwd: params.cwds[0], skills: [], errors: [] }] };
  if (method === 'plugin/installed') return { marketplaces: [], marketplaceLoadErrors: [] };
  if (method === 'experimentalFeature/list') return { data: [{ name: 'multi_agent', enabled: false }], nextCursor: null };
  if (method === 'app/installed') return { apps: [] };
  return undefined;
}

export class FixtureCodexDriver extends Driver {
  constructor(options: CodexDriverOptions = {}) { super({ confinedSetup: fixtureSetup, ...options }); }
}
