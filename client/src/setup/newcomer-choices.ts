import { useEffect, useMemo, useState } from 'react';
import type { RuntimeDetectionReport } from '@shared/runtime-contract';
import { runtimeChoices, type RuntimeChoice } from '@shared/starters';
import type { LocalServerState } from '@shared/local-runtimes';
import { useLocalServers } from '../agents/LocalServer';
import { moduleOn, offeredChoices } from '../modules';
import { platformApi } from '../platform/api';

export function newcomerChoices(found: readonly RuntimeChoice[], servers: readonly LocalServerState[]): RuntimeChoice[] {
  const choices = found.filter(c => !c.key.startsWith('local-'));
  // One local runtime choice. Its model picker can select another configured model.
  for (const server of servers) {
    const model = server.state === 'running' && server.models?.find(m => m.loaded);
    if (!model) continue;
    choices.push({ key: 'local-strata', backend: 'local', localRuntime: 'strata', label: model.id + ' · on this PC', signedIn: 'not-needed', localEndpoint: server.id, localModel: model.id });
    break;
  }
  return choices;
}

export function useNewcomerChoices(detection?: RuntimeDetectionReport) {
  const enabled = moduleOn('local-models');
  const servers = useLocalServers(enabled);
  const allChoices = useMemo(() => offeredChoices(runtimeChoices(detection)), [detection, enabled]);
  const choices = useMemo(() => newcomerChoices(allChoices, enabled && !servers.error ? servers.list ?? [] : []), [allChoices, enabled, servers.list, servers.error]);
  return { choices, allChoices, localModel: choices.find(c => c.key === 'local-strata')?.localModel };
}

/** Whether the Claude desktop app is here while Claude Code isn't: that person has an app this one can't work with yet. */
export function useClaudeApp(detection?: RuntimeDetectionReport): boolean {
  const missing = !!detection && !detection.runtimes.find(r => r.key === 'claude')?.installed;
  const [app, setApp] = useState(false);
  useEffect(() => {
    if (!missing) return;
    let live = true;
    void platformApi.agentsDetected().then(scan => { if (live) setApp(scan.agents.some(a => a.id === 'claude-desktop' && a.installed)); }, () => undefined);
    return () => { live = false; };
  }, [missing]);
  return missing && app;
}
