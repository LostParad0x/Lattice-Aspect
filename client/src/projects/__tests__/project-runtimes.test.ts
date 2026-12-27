import { describe, expect, it } from 'vitest';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';
import { PROJECT_RUNTIMES, who } from '../ProjectsView';

/** A project page names every runtime the same way the rest of the app does, and offers each one that takes a folder (2026-11-05). */
describe('project page runtimes', () => {
  it('offers every runtime New agent can start in a project folder', () => {
    expect([...PROJECT_RUNTIMES]).toEqual([...MANAGED_RUNTIMES]);
    expect(PROJECT_RUNTIMES).toEqual(expect.arrayContaining(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']));
  });

  it('names a session by its runtime and where it lives', () => {
    expect(who({ provider: 'claude', app: { conversationId: 'c1' } as never, origin: 'claude-desktop' })).toBe('Claude app');
    expect(who({ provider: 'codex', origin: 'codex-other' })).toBe('Codex · CLI');
    expect(who({ provider: 'grok', origin: 'agentic-os', managedId: 'm1' })).toBe('Grok · Lattice Aspect');
    expect(who({ provider: 'cursor', origin: 'agentic-os', managedId: 'm2' })).toBe('Cursor (removed) · Lattice Aspect');
    expect(who({ provider: 'opencode', origin: 'agentic-os', managedId: 'm3' })).toBe('OpenCode · Lattice Aspect');
    expect(who({ provider: 'local', origin: 'agentic-os', managedId: 'm4' })).toBe('Local · Lattice Aspect');
    expect(who({ provider: 'antigravity', origin: 'agentic-os', managedId: 'm5' })).toBe('Gemini · Lattice Aspect');
  });
});
