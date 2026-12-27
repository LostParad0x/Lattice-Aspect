import fs from 'node:fs';
import path from 'node:path';

/** Captures the on-disk format from the cockpit merge, independently of the current profile writer. */
export function legacyOpenCodeProfile(profile: string, agentId: string, trusted: boolean, route?: { providerId: string; modelId: string; baseUrl: string; authentication: 'none'; contextTokens?: number }, version = trusted ? 3 : 2) {
  const marker = path.join(profile, '.lattice-opencode-profile.json');
  const config = path.join(profile, 'config', 'opencode', 'opencode.json');
  const write = (file: string, data: object) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  };
  const binding = route && (version === 4 ? { providerId: route.providerId, modelId: route.modelId, baseUrl: `${new URL(route.baseUrl).protocol}//${new URL(route.baseUrl).hostname}/v1`, authentication: route.authentication } : route);
  if (trusted) {
    write(marker, { version, owner: 'lattice-aspect', mode: 'trusted-owner-home', conformance: false, agentId, route: binding });
  } else {
    if (!route) throw new Error('A controlled legacy fixture requires a route');
    write(marker, { version, owner: 'lattice-aspect', mode: 'controlled', permissions: 'ask', plugins: 'none', savedApprovals: 'never-always', agentId, route: binding });
    write(config, {
      $schema: 'https://opencode.ai/config.json',
      permissions: [{ action: '*', resource: '*', effect: 'ask' }],
      plugins: [],
      ...(version === 4 ? { agents: { title: { disabled: true } } } : {}),
      model: `${route.providerId}/${route.modelId}`,
      policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: route.providerId, effect: 'allow' }],
      providers: { [route.providerId]: { package: '@opencode/ai/providers/openai-compatible', settings: version === 4 ? {} : { baseURL: route.baseUrl }, models: { [route.modelId]: version === 4 || route.contextTokens === undefined ? {} : { limit: { context: route.contextTokens } } } } },
    });
  }
  return { marker, config };
}
