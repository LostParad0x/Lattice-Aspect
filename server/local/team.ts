import { randomUUID } from 'node:crypto';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { localCatalog, localHardware, localServers } from './routes.js';
import { agentDefaultsOf } from '../../shared/access.js';
import { LOCAL_ENDPOINT_ID, localRuntimeOf } from '../../shared/local-runtimes.js';
import { profileEndpointId } from '../../shared/local-profiles.js';
import { profileDisplayName } from '../../shared/local-oneclick.js';
import { distinctName, localTeammateConfig, type LocalTeamAdded, type LocalTeamReport, type LocalTeammate } from '../../shared/local-team.js';
import type { ManagedSession } from '../../shared/unified.js';

/**
 * A running local model joins the team in one press (2026-11-23; shared/local-team.ts, docs/LOCAL-MODELS.md §26): the one
 * way the Local models card, the Servers tab, the agents' tool and the voice make a Local · Strata agent of a running
 * endpoint. It reads the endpoint's state fresh (it must answer, and list a model), names the agent from the catalog's
 * display name when its model is a catalog model's file (else the server's name), gives it exactly the permissions New
 * agent proposes for a new Local · Strata agent (localTeammateConfig, under the owner's starting point), and creates it
 * through the managed service's own create, as New agent's Start does first. It sends nothing and starts no turn: the
 * owner's first message does that. An exact retry (the same idempotency key) returns the same agent.
 */

const KEY = /^[A-Za-z0-9-]{8,80}$/;

/** Every Local · Strata agent bound to an endpoint, not archived, newest first. */
export function localTeam(ctx: AppContext): LocalTeamReport {
  const list = ctx.agents.managed?.list() ?? [];
  const mates = list.filter((s) => s.provider === 'local' && !s.archivedAt && localRuntimeOf(s.config) === 'strata' && !!s.config.localEndpoint)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((s): LocalTeammate => ({ endpoint: s.config.localEndpoint!, id: s.id, key: s.key, title: s.title }));
  return { teammates: mates };
}

/** The name an endpoint's agent gets: the catalog's display name for a launch profile whose model is a catalog model's file,
 * else the profile's or the endpoint's own name. */
export function teammateName(ctx: AppContext, endpoint: string, label: string): string {
  const v = ctx.localProfiles?.report().profiles.find((x) => profileEndpointId(x.profile.id) === endpoint);
  if (!v) return label;
  return profileDisplayName(v, localCatalog(ctx).report(localHardware(ctx).latest()));
}

/** Add the running model on an endpoint to the team: one managed Local · Strata agent, made and not started. */
export async function addLocalToTeam(ctx: AppContext, raw: unknown): Promise<LocalTeamAdded> {
  const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const managed = ctx.agents.managed;
  if (!managed) throw coded('Managed agents are not available in this service.', 'UNAVAILABLE');
  if (typeof b.endpoint !== 'string' || !LOCAL_ENDPOINT_ID.test(b.endpoint)) throw coded('Send the endpoint of a model server, as Local models lists it. Nothing was created.', 'BAD_REQUEST');
  if (b.projectId !== undefined && (typeof b.projectId !== 'string' || b.projectId.length > 200)) throw coded('Send the project as its id. Nothing was created.', 'BAD_REQUEST');
  if (b.idempotencyKey !== undefined && (typeof b.idempotencyKey !== 'string' || !KEY.test(b.idempotencyKey))) throw coded('Send the idempotency key as 8 to 80 letters, digits and dashes. Nothing was created.', 'BAD_REQUEST');
  const endpoint = b.endpoint;
  // the server must answer now and list a model: an agent is bound to a model the server serves
  let st;
  try { st = await localServers(ctx).state(endpoint, true); } catch { throw coded('There is no model server with that endpoint. Local models lists them. Nothing was created.', 'NOT_FOUND'); }
  if (st.state !== 'running') throw coded(`${st.label} is not running, so it cannot join your team yet. Start it, then add it. Nothing was created.`, 'CONFLICT');
  const model = st.models?.find((m) => m.loaded)?.id ?? st.model ?? st.models?.[0]?.id;
  if (!model) throw coded(`${st.label} answers but lists no model, so there is nothing to talk to. Nothing was created.`, 'CONFLICT');
  const project = typeof b.projectId === 'string' && b.projectId ? ctx.store.state.projects.find((p) => p.id === b.projectId && !p.archived && !!p.rootPath) : undefined;
  if (typeof b.projectId === 'string' && b.projectId && !project) throw coded('That project is not available for an agent (it has no folder, or it is archived). Nothing was created.', 'BAD_REQUEST');
  // a name no other agent has: a second agent on the same model is "<name> 2" (2026-11-23)
  const name = distinctName(teammateName(ctx, endpoint, st.label), managed.list().filter((x) => !x.archivedAt).map((x) => x.title));
  const config = localTeammateConfig(model, endpoint, agentDefaultsOf(ctx.store.state.preferences.agentDefaults));
  const key = typeof b.idempotencyKey === 'string' ? b.idempotencyKey : randomUUID();
  const before = managed.all().length;
  const s: ManagedSession = managed.create({ idempotencyKey: `local-team:${key}`, provider: 'local', title: name, ...(project ? { projectId: project.id } : {}), config });
  const window = st.context ?? st.contextTokens;
  return { teammate: { endpoint, id: s.id, key: s.key, title: s.title }, model, ...(window ? { window } : {}), created: managed.all().length > before };
}
