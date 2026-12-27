import { describe, expect, it } from 'vitest';
import type { PlatformCapabilityState } from '@shared/platform';
import { callsignName, capabilityOperational, catalogCounts, groupRequirements, groupTools, offeredTo, permissionLabel, remoteAgentNames, requirementCounts, toolInvocable, uncoveredCrew } from '../connections-view';
import { catalog, readiness } from './fixtures';

describe('what reads as operational (2026-10-24)', () => {
  it('only available and read-only capabilities do', () => {
    const states: PlatformCapabilityState[] = ['available', 'read-only', 'needs-approval', 'disabled', 'unsupported', 'unavailable', 'unverified'];
    expect(states.filter(capabilityOperational)).toEqual(['available', 'read-only']);
  });

  it('a tool is invocable only when available here and not blocked by this build', () => {
    const t = catalog().tools;
    const by = (id: string) => t.find((x) => x.id === id)!;
    expect(toolInvocable(by('git.status'))).toBe(true);
    expect(toolInvocable(by('files.write'))).toBe(false); // schema only
    expect(toolInvocable(by('remote.ssh'))).toBe(false); // unavailable
    expect(toolInvocable(by('terminal.run'))).toBe(false); // available, but blocked
    expect(catalogCounts(t)).toBe('6 tools · 3 available · 1 blocked · 1 listed, not usable yet · 1 unavailable');
  });

  it('groups the catalog by category in a fixed order, an unknown category last', () => {
    const g = groupTools(catalog().tools);
    expect(g.map((x) => `${x.label}:${x.tools.map((t) => t.id).join(',')}:${x.invocable}`)).toEqual(['Files:files.list,files.write:1', 'Terminal:terminal.run:0', 'Git:git.status:1', 'Remote machines:remote.ssh:0', 'custom:x.custom:1']);
  });

  it('names permission classes and callers as the catalog does, and never turns a caller into a crew member', () => {
    expect(permissionLabel('local-exec')).toBe('Local commands');
    expect(offeredTo('any')).toBe('any caller');
    expect(offeredTo(['kepler', 'local-cli'])).toBe('kepler, local-cli');
    expect(offeredTo(['user', 'managed-agent', 'mcp-client'])).toBe('you, managed agents, MCP clients');
    expect(offeredTo([])).toBe('no caller');
  });
});

describe('the Not connected list stays consistent with the sections above it', () => {
  it('names the remote agents from the readiness report and leaves GPT Work to its own line', () => {
    expect(remoteAgentNames(readiness())).toBe('ChatGPT (Aura) and Grok Bot (Nova)');
    expect(uncoveredCrew(readiness())).toBe('GPT Work (Odyssey)');
    expect(callsignName({ callsign: 'polaris' })).toBeUndefined();
  });

  it('names no crew member until the service does, as on any install without "remoteAgents"', () => {
    for (const mcp of [{ agents: [] }, undefined]) {
      expect(remoteAgentNames(mcp)).toBe('');
      expect(uncoveredCrew(mcp)).toBe('');
    }
    expect(callsignName({})).toBeUndefined();
  });

  it('groups what a remote agent needs, what waits on Robin first, and all done is still not connected', () => {
    const aura = readiness().agents[0]!.requirements;
    expect(groupRequirements(aura).map((g) => `${g.label}:${g.items.map((r) => r.id).join(',')}`)).toEqual(['Needs your approval:ingress', 'Open:oauth', 'Done:tools']);
    expect(groupRequirements([{ status: 'open' as const }]).map((g) => g.label)).toEqual(['Open']);
    expect(requirementCounts(aura)).toBe('1 needs your approval · 1 open · 1 done');
    expect(requirementCounts([...aura, { status: 'needs-owner-approval' }])).toBe('2 need your approval · 1 open · 1 done');
    expect(requirementCounts([{ status: 'done' }])).toBe('All 1 done; still not connected in this build.');
    expect(requirementCounts([])).toBe('No requirement is listed.');
  });
});
