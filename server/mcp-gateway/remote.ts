import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v4';
import type { Backend } from './backend.js';
import { ALL_TOOL_NAMES } from './contracts.js';
import { oauthSchema, JwtAuthenticator } from './oauth.js';
import { Credentials, listenerId, type Audit, type Authenticator, type TurnCap } from './security.js';
import { startGateway, type ListenerProfile } from './server.js';
import type { EventService } from './event-service.js';
import { eventRefusalReason } from './event-config.js';

/**
 * Remote listener profiles (2026-10-25; docs/AGENTIC-OS-MCP-REMOTE-READINESS.md, option A, R1/R4/R8/R11). Each remote
 * agent gets its own loopback listener that only its connector forwards to (OpenAI's tunnel-client for Aura, a tunnel
 * connector for Nova): the exact public Host it was configured with, its own principals (Nova: a bearer credential bound
 * to this listener; Aura: OAuth access tokens), its own rate limits, and the same eight read-only tools. The local
 * listener (4875) and its guards are untouched. Nothing listens unless remote.json says so, `enabled: false` there turns
 * every remote listener off on the next request, and a configuration that does not validate starts none of them.
 */

/** Ports a remote listener may never take: the app (4870-4874), the local gateway (4875), the Agent Panel bridge (4876-4877). */
const RESERVED = new Set([4870, 4871, 4872, 4873, 4874, 4875, 4876, 4877]);
const host = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,62}\.)+[a-z]{2,63}$/).max(253);

export const listenerSchema = z.object({
  id: listenerId,
  port: z.number().int().min(1024).max(65535).refine((p) => !RESERVED.has(p), 'That port is taken by Lattice Aspect or the Agent Panel.'),
  /** The public name the connector sends as Host (for example nova-mcp.example.com); nothing else is admitted. */
  hosts: z.array(host).min(1).max(4),
  auth: z.discriminatedUnion('kind', [z.object({ kind: z.literal('bearer') }).strict(), oauthSchema]),
}).strict();

export const remoteSchema = z.object({ version: z.literal(1), enabled: z.boolean(), listeners: z.array(listenerSchema).max(4) }).strict().superRefine((v, ctx) => {
  if (new Set(v.listeners.map((l) => l.id)).size !== v.listeners.length || new Set(v.listeners.map((l) => l.port)).size !== v.listeners.length) ctx.addIssue({ code: 'custom', message: 'Duplicate listener ids or ports.' });
});
export type RemoteConfig = z.infer<typeof remoteSchema>;
export type RemoteListener = z.infer<typeof listenerSchema>;

export function readRemote(file: string): RemoteConfig {
  if (!path.isAbsolute(file)) throw new Error('The remote configuration must be an absolute path.');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid remote configuration.');
  return remoteSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** A listener as configured now: re-read for every request, so a change or removal applies at once. */
function current(file: string, id: string): RemoteListener | undefined {
  try {
    const c = readRemote(file);
    return c.enabled ? c.listeners.find((l) => l.id === id) : undefined;
  } catch {
    return undefined;
  }
}

export function remoteProfile(file: string, listener: RemoteListener): ListenerProfile {
  const oauth = listener.auth.kind === 'oauth' ? listener.auth : undefined;
  const metadataUrl = oauth ? `${new URL(oauth.resource).origin}/.well-known/oauth-protected-resource${new URL(oauth.resource).pathname === '/' ? '' : new URL(oauth.resource).pathname}` : undefined;
  const eventAccess = (): 'allowed' | 'denied' | 'unknown' => {
    try {
      const config = readRemote(file), now = config.enabled ? config.listeners.find(l => l.id === listener.id) : undefined;
      return now && now.port === listener.port && now.auth.kind === listener.auth.kind && now.hosts.join() === listener.hosts.join() ? 'allowed' : 'denied';
    } catch { return 'unknown'; }
  };
  return {
    id: listener.id,
    hosts: listener.hosts,
    // The listener keeps its port and authentication kind; changes to them need a restart.
    enabled: () => eventAccess() === 'allowed',
    eventAccess,
    ...(oauth
      ? {
          metadata: () => {
            const now = current(file, listener.id);
            const a = now?.auth.kind === 'oauth' ? now.auth : oauth;
            return { resource: a.resource, authorization_servers: [a.issuer], scopes_supported: a.accessScope ? [a.accessScope] : [...ALL_TOOL_NAMES], bearer_methods_supported: ['header'], resource_name: 'Lattice Aspect' };
          },
          challenge: `Bearer resource_metadata="${metadataUrl}", scope="${oauth.accessScope ?? ALL_TOOL_NAMES.join(' ')}"`,
          toolSecurity: true,
          ...(oauth.accessScope ? { toolScope: oauth.accessScope } : {}),
        }
      : {}),
  };
}

export function remoteAuthenticator(file: string, clientsFile: string, listener: RemoteListener): Authenticator {
  if (listener.auth.kind === 'bearer') return new Credentials(clientsFile, Date.now, listener.id);
  const dir = path.dirname(file);
  return new JwtAuthenticator(() => {
    const now = current(file, listener.id);
    if (now?.auth.kind !== 'oauth') throw new Error('This listener is no longer configured for OAuth.');
    return now.auth;
  }, (name) => path.join(dir, name));
}

/**
 * Starts every configured remote listener, each checked before it binds (its keys, principals or credentials must
 * read). One that fails is not started and is reported by id only; the others and the local listener are unaffected.
 */
export async function startRemoteListeners(opts: { file: string; clientsFile: string; backend: Backend; localPort: number; audit?: Audit; turnCap?: TurnCap; eventFactory?: (listener: RemoteListener, auth: Authenticator, profile: ListenerProfile) => Promise<EventService | undefined> }) {
  const config = readRemote(opts.file);
  const started: Array<{ id: string; url: string; close: () => Promise<void> }> = [];
  const refused: string[] = [];
  const eventsRefused: string[] = [];
  /** The reason each refusal was made, in words (eventRefusalReason), keyed by listener id. */
  const eventsRefusedReasons: Record<string, string> = {};
  if (!config.enabled) return { started, refused, eventsRefused, eventsRefusedReasons };
  for (const listener of config.listeners) {
    let events: EventService | undefined;
    try {
      if (listener.port === opts.localPort || listener.port === Number(new URL(opts.backend.origin).port)) throw new Error('Port clash.');
      const credentials = remoteAuthenticator(opts.file, opts.clientsFile, listener), profile = remoteProfile(opts.file, listener);
      if (opts.eventFactory) { try { events = await opts.eventFactory(listener, credentials, profile); } catch (error) { eventsRefused.push(listener.id); eventsRefusedReasons[listener.id] = eventRefusalReason(error); } }
      const gateway = await startGateway({ port: listener.port, credentials, backend: opts.backend, profile, ...(events ? { events } : {}), ...(opts.audit ? { audit: opts.audit } : {}), ...(opts.turnCap ? { turnCap: opts.turnCap } : {}) });
      started.push({ id: listener.id, url: gateway.url, close: gateway.close });
    } catch {
      await events?.close().catch(() => undefined);
      refused.push(listener.id);
    }
  }
  return { started, refused, eventsRefused, eventsRefusedReasons };
}
