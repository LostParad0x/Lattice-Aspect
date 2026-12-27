import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { accepted, askShare } from '../collab/share/routes.js';
import { configuredEndpoints } from '../local/routes.js';
import { SharedCompute, type ComputeCollab } from './shared.js';
import type { DoorModel } from './door.js';

/**
 * Computers used between people in a shared project (server/compute/shared.ts), given what it needs of the running app: the
 * Shared projects engine for the grants and the way there, and this PC's own model servers, ComfyUI and other computers. What
 * someone else shares with this person is never among them, so it can't be passed on.
 */
function collabOf(ctx: AppContext): ComputeCollab | undefined {
  const s = ctx.collab;
  if (!s || s.supervisor.status().state !== 'ready') return undefined;
  return {
    projects: () => s.projects().projects.filter((p) => p.open && p.active && !p.ended).map((p) => p.projectId),
    members: async (id) => {
      const { people } = await s.project(id), me = people?.find((p) => p.you), device = me?.devices.find((d) => d.thisDevice);
      return me && device ? { me: me.personId, device: device.deviceId, people: people!.map((p) => ({ personId: p.personId, name: p.label ?? 'Someone', active: p.status === 'active' })) } : undefined;
    },
    ask: async (op, body) => {
      const r = await askShare(s, op, body);
      if ('durability' in r) accepted(r as { durability: string; code: string | null });
      return r;
    },
  };
}

export function makeSharedCompute(ctx: AppContext): SharedCompute {
  const models = (): DoorModel[] => [
    ...[...configuredEndpoints(ctx), ...(ctx.localProfiles?.endpoints() ?? [])].map((e) => ({ ...e, computer: 'pc' })),
    ...(ctx.machines?.endpoints() ?? []).flatMap((e) => { const computer = ctx.machines!.computerOf(e.id); return computer ? [{ ...e, computer }] : []; }),
  ];
  return new SharedCompute({
    dataDir: ctx.config.dataDir, collab: () => collabOf(ctx), models,
    computers: () => { const card = ctx.localMedia?.studio.report().card?.name; return [{ id: 'pc', label: 'This PC', ...(card ? { card } : {}) }, ...(ctx.machines?.names() ?? [])]; },
    media: () => ctx.localMedia, pause: ctx.pause,
    changed: (project) => { ctx.localProfiles?.syncLiveEndpointsFile(); if (project) ctx.collab?.feed.change('project', project); else ctx.collab?.feed.change('projects'); },
    settled: () => ctx.localMedia?.shared.sync(),
  });
}

const wired = new WeakSet<object>();
/** From the collaboration module's start: follow the engine, and stop with the module. */
export function attachCompute(ctx: AppContext): void {
  const s = ctx.collab, shared = ctx.sharedCompute;
  if (!s || !shared) return;
  shared.start();
  if (wired.has(s)) return;
  wired.add(s);
  s.supervisor.on('share-change', (e) => { if (e.share === 'compute') shared.touch(e.projectId); });
  s.supervisor.on('peer-state', () => shared.touch());
  s.supervisor.on('ready', () => shared.touch());
}

/** The model servers on other computers, the person's own and those shared with them, as one list (server/local/servers.ts). */
export const elsewhere = (ctx: AppContext) => {
  const both = () => [ctx.machines, ctx.sharedCompute].filter((x) => !!x), of = (id: string) => both().find((x) => x.has(id));
  const gone = () => coded('That model server is not in the list any more.', 'NOT_FOUND');
  return {
    has: (id: string) => !!of(id), serverState: (id: string) => of(id)?.serverState(id), states: () => both().flatMap((x) => x.states()),
    startEndpoint: async (id: string) => { const x = of(id); if (!x) throw gone(); await x.startEndpoint(id); },
    stopEndpoint: async (id: string) => { const x = of(id); if (!x) throw gone(); await x.stopEndpoint(id); },
  };
};
