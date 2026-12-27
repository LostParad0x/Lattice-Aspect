import path from 'node:path';
import type { AppContext } from '../app.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import { coded } from '../lib/http.js';
import { clip, gateOf, handedOf, jobOf, localTool, recorded, refusePaused, takesLocalTools, waitWhile, type Turn } from './agent-tools-common.js';
import { configuredEndpoints, hubCompare, hubOpened, hubSearchFor, localCatalog, localDetector, localHardware, localServers } from './routes.js';
import { modelCards, type ModelCardItem } from './component.js';
import { addLocalToTeam } from './team.js';
import { LOCAL_MODEL_TOOLS, type LocalModelToolName } from '../../shared/local-agent-tools.js';
import { gib, type HardwareProfile } from '../../shared/local-hardware.js';
import { downloadActive, setActive, type DownloadView, type SetView } from '../../shared/local-models.js';
import { ONECLICK_STEP_WORDS, oneClickActive, sizeText, type OneClickPlan, type OneClickRunView } from '../../shared/local-oneclick.js';
import { profileEndpointId, type LlamaDevice, type ProfileView } from '../../shared/local-profiles.js';
import { LOCAL_ENDPOINT_ID, type LocalServerState } from '../../shared/local-runtimes.js';
import { hubRefProblem, type HubOpen, type HubSearch } from '../../shared/local-hub-search.js';
import { agentAnswer, agentCompareAnswer, notFoundAnswer } from '../../shared/local-assessment-view.js';
import { redactMcpText } from '../lib/mcp-text.js';
import type { ManagedAction, ManagedSession } from '../../shared/unified.js';

/**
 * Local models for agents (2026-11-23; shared/local-agent-tools.ts holds the rule, the words and the inputs). Eleven of
 * Lattice Aspect's own tools, each answered by the very calls the Local models panel makes, refused with their sentences:
 *
 * - local_models_status: what opening the panel reads (the hardware, kept a minute, and the backends, kept five minutes; at
 *   most 10 s, and nothing new while paused), the launch profiles and configured endpoints, the one-press plan
 *   (OneClick.report: the model it picks, the window, never 32,768 by default, the card, what it downloads) and what is
 *   downloading or setting up now.
 * - local_models_search, local_models_open, local_models_compare: the panel's Hugging Face search, opened result and
 *   side-by-side comparison (routes.ts hubSearchFor, hubOpened, hubCompare). local_models_compare also places an
 *   informational model-compare card in the calling conversation.
 * - local_models_download, local_models_setup: never act directly (the owner, 2026-11-26). Each places a
 *   model-choice confirmation card in the calling conversation through modelCards(ctx).place(...); nothing downloads or is
 *   set up until the owner presses it there.
 * - local_models_progress, local_models_cancel: the download, set or setup by its id, waited for up to 15 s (the tool
 *   bridge gives a call 20); Cancel only for one this agent started (card-started jobs are cancelled on the card or in Local models).
 * - local_models_start, local_models_stop: a launch profile's Start and Stop, or a configured endpoint's.
 * Each start is refused while Lattice Aspect is paused, in the pause's own words; stopping and cancelling never are.
 */

const SERVER_ID = /^[a-f0-9]{8}$/;

/** At most `ms` for a promise: its value, or undefined when it took longer or failed. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let t: NodeJS.Timeout | undefined;
  try { return await Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => { t = setTimeout(() => r(undefined), ms); })]); }
  finally { if (t) clearTimeout(t); }
}

function hardwareView(h: HardwareProfile | null): Record<string, unknown> {
  if (!h) return { read: false, says: 'This PC has not been read yet.' };
  const n = (v: number | null) => (v === null ? null : gib(v));
  return {
    as_of: h.at,
    cards: h.gpus.filter((g) => g.integrated.value !== true).map((g) => ({ name: clip(g.name, 120), memory: n(g.dedicatedTotalBytes.value), free: n(g.dedicatedFreeBytes.value) })),
    ram: n(h.memory.totalBytes.value), ram_free: n(h.memory.freeBytes.value),
  };
}

/** The card a launch profile's server is on, in words (2026-11-23, list 3 real use: a server pinned to Vulkan0 read card
 * null): the device it names, by the name the build's own device list gave it when that was read in this run, else the
 * device as named; else its card label; else null (left to the build). */
export function profileCard(v: Pick<ProfileView, 'profile'>, devices?: (executable: string) => LlamaDevice[] | undefined): string | null {
  const wanted = (v.profile.devices ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  if (wanted.length) {
    const list = v.profile.executable ? devices?.(v.profile.executable) : undefined;
    return wanted.map((w) => { const d = list?.find((x) => x.id === w); return d ? `${d.name} (${w})` : w; }).join(', ');
  }
  return v.profile.card ?? null;
}

const profileView = (v: ProfileView, devices?: (executable: string) => LlamaDevice[] | undefined) => ({
  id: v.profile.id, kind: 'launch profile', name: clip(v.profile.name, 120), state: v.state, backend: v.backendLabel, model: clip(path.basename(v.profile.model), 200),
  window: v.servedWindow ?? v.profile.contextTokens ?? null, ...(v.servedWindow !== undefined ? { window_served: true } : {}), card: profileCard(v, devices), port: v.profile.port,
  endpoint: v.endpointId ?? (v.state === 'running' ? profileEndpointId(v.profile.id) : null), startable: v.startable, ...(v.detail ? { detail: clip(v.detail, 400) } : {}),
});
/** local_models_status's servers: each launch profile once, with its card, then the configured endpoints that are no launch
 * profile's own (2026-11-23, list 3 real use: one server was listed twice, as its profile and as its endpoint). */
export function statusServers(profiles: readonly ProfileView[], endpoints: readonly LocalServerState[], devices?: (executable: string) => LlamaDevice[] | undefined): Array<Record<string, unknown>> {
  return [...profiles.map((v) => profileView(v, devices)), ...endpoints.filter((e) => !profiles.some((v) => e.id === profileEndpointId(v.profile.id))).map(endpointView)];
}

const endpointView = (e: LocalServerState) => ({
  id: e.id, kind: 'configured endpoint', name: clip(e.label, 120), state: e.state, ...(e.model ? { model: clip(e.model, 200) } : {}), window: e.context ?? e.contextTokens ?? null,
  endpoint: e.id, can_start: e.canStart, can_stop: e.canStop, ...(e.detail ? { detail: clip(e.detail, 400) } : {}),
});

function planView(p: OneClickPlan): Record<string, unknown> {
  const m = p.model;
  return {
    state: p.state, ...(p.why ? { why: clip(p.why, 400) } : {}),
    ...(m ? { model: {
      id: m.id, name: m.name, full_name: m.fullName, window: m.window, window_default: m.windowDefault, ...(m.windowMax ? { window_max: m.windowMax.tokens } : {}), window_note: clip(m.windowNote, 300),
      windows: m.windows.slice(0, 6).map((w) => ({ tokens: w.tokens, fits: w.fits, ...(w.needBytes !== null ? { needs: sizeText(w.needBytes) } : {}), ...(w.short ? { short: true } : {}) })),
      ...(m.figure ? { speed: `${m.figure}${m.phrase ? `, ${m.phrase}` : ''}` } : {}), size: sizeText(m.bytes), to_download: sizeText(m.missingBytes), ...(m.source ? { source: m.source.repo } : {}), ...(m.pickedWhy ? { picked_why: clip(m.pickedWhy, 300) } : {}),
    } } : {}),
    ...(p.card ? { card: p.card } : {}),
    ...(p.engine ? { engine: p.engine.have ? { have: true, label: clip(p.engine.label, 160) } : { have: false, name: p.engine.name, size: sizeText(p.engine.bytes) } } : {}),
    // nothing to download is said so (2026-11-23: a plan with nothing to fetch read "1 MiB", sizeText's floor)
    download_size: p.downloadBytes ? sizeText(p.downloadBytes) : 'nothing', space: p.space.map((x) => ({ drive: x.drive, needs: sizeText(x.needBytes), free: x.freeBytes === null ? null : sizeText(x.freeBytes), enough: x.enough })),
    ...(p.blocked ? { blocked: clip(p.blocked, 400) } : {}),
    ...(p.server ? { server: { id: p.server.profileId, name: p.server.name, state: p.server.state, endpoint: p.server.endpoint, model: p.server.model, ...(p.server.window ? { window: p.server.window } : {}) } } : {}),
    catalog_models: p.suggestions.list.map((x) => ({ id: x.model.id, name: x.model.name, size: sizeText(x.bytes), ...(x.window ? { window: x.window } : {}), ...(x.card ? { card: x.card } : {}) })),
    // every model that fits a card here (2026-11-23), any of which local_models_setup takes as model, with the card to run it
    // on as card
    every_model: p.choices.slice(0, 24).map((x) => ({ id: x.id, name: clip(x.name, 120), ...(x.here ? { on_this_pc: true } : { size: sizeText(x.bytes) }), ...(x.window ? { window: x.window } : {}), ...(x.card ? { card: x.card } : {}) })),
    cards: p.cards.map((c) => c.short),
  };
}

const downloadView = (d: DownloadView) => ({ id: d.id, kind: 'download', state: d.state, active: downloadActive(d), file: clip(d.fileName, 200), folder: clip(d.folder, 400), received: sizeText(d.receivedBytes), total: d.totalBytes === null ? null : sizeText(d.totalBytes), ...(d.bytesPerSecond ? { speed: `${sizeText(d.bytesPerSecond)}/s` } : {}), ...(d.detail ? { detail: clip(d.detail, 400) } : {}) });
const setView = (s: SetView) => ({
  id: s.id, kind: 'download', state: s.state, active: setActive(s), repo: s.repo, revision: s.revision, folder: clip(s.dir, 400), done: sizeText(s.doneBytes), total: sizeText(s.totalBytes),
  ...(s.current !== null && s.files[s.current] ? { current_file: clip(s.files[s.current]!.path, 300) } : {}), files: s.files.length, ...(s.detail ? { detail: clip(s.detail, 400) } : {}),
});
const runView = (r: OneClickRunView) => ({
  id: r.id, kind: 'setup', state: r.state, active: oneClickActive(r), model: clip(r.model.name, 160), ...(r.window ? { window: r.window } : {}), ...(r.card ? { card: r.card.name } : {}), step: r.step, folders: r.folders,
  steps: r.steps.map((s) => ({ step: s.id, does: ONECLICK_STEP_WORDS[s.id], state: s.state, ...(s.detail ? { detail: clip(s.detail, 300) } : {}), ...(s.progress ? { done: sizeText(s.progress.doneBytes), total: s.progress.totalBytes === null ? null : sizeText(s.progress.totalBytes) } : {}) })),
  ...(r.facts.endpoint ? { endpoint: r.facts.endpoint } : {}), ...(r.facts.profileId ? { server: r.facts.profileId } : {}), ...(r.detail ? { detail: clip(r.detail, 400) } : {}),
});

const searchView = (r: HubSearch) => ({
  term: r.term, sort: r.sort, results: r.results.map((x) => ({ repo: x.repo, downloads: x.downloads, likes: x.likes, updated: x.updatedAt, licence: x.licence, ...(x.gated ? { gated: x.gated } : {}), parameters: x.parameters, context: x.contextTokens, architecture: x.architecture, ...(x.catalog ? { catalog: x.catalog } : {}) })),
  ...(r.left ? { left_out: `${r.left} that Hugging Face files as image, video, speech or embedding models` } : {}), next: 'local_models_open a repo to see its choices for this PC.',
});
const openedView = (o: HubOpen) => ({
  repo: o.repo, revision: o.sha, licence: o.licence, ...(o.gated ? { gated: o.gated } : {}), page: o.page, ...(o.max ? { window_max: o.max.tokens } : {}),
  pick: o.pick ? { choice: o.pick.id, why: clip(o.pick.why, 400) } : null, ...(o.noPick ? { no_pick: clip(o.noPick, 400) } : {}),
  choices: o.choices.slice(0, 40).map((c) => ({
    choice: c.id, label: c.label, size: c.totalBytes === null ? null : sizeText(c.totalBytes), offered: c.offered, ...(c.why ? { why: clip(c.why, 300) } : {}),
    ...(c.card ? { card: c.card } : {}), window: c.window, ...(c.how ? { how: c.how } : {}), ...(c.short ? { short: true } : {}), says: clip(c.says, 300), ...(c.catalog ? { catalog: c.catalog.id } : {}), ...(c.measured ? { measured: c.measured } : {}),
  })),
  ...(o.target ? { downloads_to: { folder: o.target.folder, drive: o.target.drive, free: o.target.freeBytes === null ? null : sizeText(o.target.freeBytes) } } : {}),
  ...(o.problem ? { problem: clip(o.problem, 400) } : {}), ...(o.notes.length ? { notes: o.notes.slice(0, 5).map((n) => clip(n, 300)) } : {}),
  next: 'local_models_download or local_models_setup with repo, revision and a choice to propose it on a card.',
});

/** The download, set or setup run with that id: whichever the services hold now, current or last. */
function jobView(ctx: AppContext, id: string): { view: Record<string, unknown>; active: boolean } | undefined {
  const lib = ctx.localModels, run = ctx.localOneClick?.view(), set = lib?.setView(), dl = lib?.download();
  if (run?.id === id) return { view: runView(run), active: oneClickActive(run) };
  if (set?.id === id) return { view: setView(set), active: setActive(set) };
  if (dl?.id === id) return { view: downloadView(dl), active: downloadActive(dl) };
  return undefined;
}

/** The calling turn's id and key for modelCards.place() (tolerates synthetic test turns that omit key). */
const actionOf = (a: Turn): Pick<ManagedAction, 'id' | 'key'> => ({ id: a.id ?? '', key: (a as Partial<Pick<ManagedAction, 'key'>>).key ?? '' });

/** Validate and open a Hugging Face choice anonymously (ownerPage: false) before placing a model-choice card. */
async function openForCard(ctx: AppContext, hub: { repo?: string; revision?: string; choice?: string }, card?: string): Promise<ModelCardItem> {
  const bad = hubRefProblem(hub);
  if (bad) throw coded(bad, 'BAD_REQUEST');
  const o = await hubOpened(ctx, hub.repo as string, { options: { ...(card ? { card } : {}), ...(typeof hub.choice === 'string' && hub.choice ? { choice: hub.choice } : {}) } });
  if (o.gated) throw coded('This repository is gated on Hugging Face: open it in Local models › Find a model to accept its terms and download it there. Nothing was downloaded.', 'BAD_REQUEST');
  if (o.sha !== hub.revision) throw coded(`${o.repo} changed on Hugging Face since local_models_open read it. Open it again before proposing it. Nothing was downloaded.`, 'CONFLICT');
  const chosen = o.choices.find((c) => c.id === hub.choice);
  if (!chosen || !chosen.offered) throw coded(chosen?.why ? `${chosen.why} Nothing was downloaded.` : `There is no offered choice "${hub.choice}" in ${o.repo}. Nothing was downloaded.`, 'BAD_REQUEST');
  return { rank: 1, opened: o, assessment: o.assessment };
}

/** The Local models tools a turn is handed (app.ts turnTools): none while the module is off or its runtime takes none of the app's tools. */
export function localModelToolsFor(ctx: AppContext, s: ManagedSession, a: Turn): HostTool[] {
  if (!ctx.localModels || !ctx.localProfiles || !takesLocalTools(s)) return [];
  const gate = gateOf(ctx, s, a);
  const { handed, notHanded } = handedOf(LOCAL_MODEL_TOOLS, gate);
  const lib = ctx.localModels, dataDir = ctx.config.dataDir;
  const oneClick = () => { if (!ctx.localOneClick) throw coded('The one-click setup is not available in this service.', 'UNAVAILABLE'); return ctx.localOneClick; };
  const hubOf = (a: { repo?: string; revision?: string; choice?: string }) => (a.repo !== undefined || a.revision !== undefined || a.choice !== undefined ? { repo: a.repo, revision: a.revision, choice: a.choice } : undefined);
  const server = (id: string): { kind: 'profile'; name: string } | { kind: 'endpoint'; name: string } => {
    const p = SERVER_ID.test(id) ? ctx.localProfiles?.report().profiles.find((v) => v.profile.id === id) : undefined;
    if (p) return { kind: 'profile', name: p.profile.name };
    const e = LOCAL_ENDPOINT_ID.test(id) ? configuredEndpoints(ctx).find((x) => x.id === id) : undefined;
    if (e) return { kind: 'endpoint', name: e.label };
    throw coded('There is no model server with that id: local_models_status lists them.', 'NOT_FOUND');
  };
  const tools: Record<LocalModelToolName, () => HostTool> = {
    local_models_status: () => localTool(ctx, s.id, 'local_models_status', async () => {
      const paused = ctx.pause.holding();
      // what opening Local models reads, kept as it keeps it; at most 10 s here, and nothing new is started while paused
      if (!paused) await within(Promise.allSettled([localHardware(ctx).read(false), localDetector(ctx).check(false)]), 10_000);
      const profiles = ctx.localProfiles?.report().profiles ?? [];
      const endpoints = (await within(localServers(ctx).all(), 5_000)) ?? [];
      const report = ctx.localOneClick ? await within(ctx.localOneClick.report(), 10_000) : undefined;
      const run = ctx.localOneClick?.view(), set = lib.setView(), dl = lib.download();
      return {
        ...(paused ? { paused: clip(paused, 300) } : {}),
        // each server once (2026-11-23): a launch profile's own endpoint is that profile, listed as it
        servers: statusServers(profiles, endpoints, (exe) => ctx.localProfiles?.capabilities?.devices(exe)),
        hardware: hardwareView(localHardware(ctx).latest()),
        one_press: report ? planView(report.plan) : { state: 'reading', why: 'The plan did not come within 10 seconds; ask again in a moment.' },
        transfers: [...(run ? [runView(run)] : []), ...(set ? [setView(set)] : []), ...(dl && !dl.set ? [downloadView(dl)] : [])],
        your_tools: handed, ...(notHanded.length ? { not_handed: notHanded } : {}),
      };
    }),
    local_models_search: () => localTool(ctx, s.id, 'local_models_search', async ({ args }) => searchView(await hubSearchFor(ctx, args.term, args.sort))),
    // "Can it run here?" (2026-11-24): a link or owner/name; the answer adds can_run, how, how_well, sources and fresh. Never
    // the owner's token: a repository Hugging Face does not list without a sign-in, or does not have, is answered "not found"
    // in the same words whatever is saved (L1), not failed
    local_models_open: () => localTool(ctx, s.id, 'local_models_open', async ({ args }) => {
      try {
        const o = await hubOpened(ctx, args.repo);
        const block = o.assessment.launch?.blocked || o.assessment.launch?.needsChoice ? o.assessment.launch.says : undefined;
        return { ...openedView(o), ...(block ? { next: clip(block, 300) } : {}), ...agentAnswer(o.assessment, redactMcpText) };
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code !== 'PROVIDER_REFUSED' && code !== 'NOT_FOUND') throw error;
        return { repo: clip(String(args.repo), 200), ...notFoundAnswer() };
      }
    }),
    local_models_compare: () => localTool(ctx, s.id, 'local_models_compare', async ({ args, session, callId }) => {
      const res = await hubCompare(ctx, args.targets);
      const placed = await modelCards(ctx).place({
        sessionId: session.id, action: actionOf(a), callId, tool: 'local_models_compare',
        madeBy: { tool: 'compare' }, hub: res.items, rankedBy: res.rankedBy, ...(res.card ? { cardName: res.card } : {}),
      });
      return { ...agentCompareAnswer(res, redactMcpText), card: placed.line };
    }),
    local_models_download: () => localTool(ctx, s.id, 'local_models_download', async ({ args, session, callId }) => {
      const hub = hubOf(args);
      if (hub && args.model) throw coded('Send a catalog model or a Hugging Face choice, not both.', 'BAD_REQUEST');
      if (!hub && !args.model) throw coded('Name a catalog model (model), or a Hugging Face choice (repo, revision and choice from local_models_open). Nothing was downloaded.', 'BAD_REQUEST');
      const placed = await recorded(ctx, session, 'local_models_download', async () => {
        if (args.model) {
          if (!localCatalog(ctx).read().catalog.models.some((m) => m.id === args.model)) throw coded('There is no model with that id in the catalog.', 'NOT_FOUND');
          return modelCards(ctx).place({ sessionId: session.id, action: actionOf(a), callId, tool: 'local_models_download', madeBy: { tool: 'download' }, catalog: args.model, rankedBy: 'proposed download' });
        }
        const item = await openForCard(ctx, hub!);
        return modelCards(ctx).place({
          sessionId: session.id, action: actionOf(a), callId, tool: 'local_models_download', madeBy: { tool: 'download' },
          hub: [item], choices: { [item.opened!.repo]: hub!.choice as string }, rankedBy: 'proposed download',
          ...(item.assessment?.how?.card ? { cardName: item.assessment.how.card } : {}),
        });
      }, (p) => ({ summary: p.view ? `proposed downloading ${hub ? hub.repo : args.model} (card ${p.view.id.replace(/-/g, '').slice(0, 8)}).` : p.line, payload: { ...(p.view ? { card: p.view.id } : {}), ...(hub ? { repo: hub.repo, revision: hub.revision, choice: hub.choice } : { model: args.model }) } }));
      return { card: placed.line, ...(placed.view ? { card_id: placed.view.id } : {}), next: 'Nothing downloads until the owner presses Download on the card; local_models_status shows what they started.' };
    }),
    local_models_setup: () => localTool(ctx, s.id, 'local_models_setup', async ({ args, session, callId }) => {
      const hub = hubOf(args);
      if (hub && args.model) throw coded('Send a catalog model or a Hugging Face choice, not both.', 'BAD_REQUEST');
      const placed = await recorded(ctx, session, 'local_models_setup', async () => {
        const madeBy = { tool: 'setup' as const, ...(args.window !== undefined ? { window: args.window } : {}) };
        if (hub) {
          const item = await openForCard(ctx, hub, args.card);
          return modelCards(ctx).place({
            sessionId: session.id, action: actionOf(a), callId, tool: 'local_models_setup', madeBy,
            hub: [item], choices: { [item.opened!.repo]: hub.choice as string }, ...(args.card ? { card: args.card } : {}),
            rankedBy: 'proposed set-up', ...(item.assessment?.how?.card ? { cardName: item.assessment.how.card } : {}),
          });
        }
        return modelCards(ctx).place({
          sessionId: session.id, action: actionOf(a), callId, tool: 'local_models_setup', madeBy,
          ...(args.model ? { catalog: args.model } : { pick: true as const }), ...(args.card ? { card: args.card } : {}),
          rankedBy: 'proposed set-up',
        });
      }, (p) => ({ summary: p.view ? `proposed setting up ${hub ? hub.repo : args.model ?? 'the one-press pick'} (card ${p.view.id.replace(/-/g, '').slice(0, 8)}).` : p.line, payload: { ...(p.view ? { card: p.view.id } : {}), ...(hub ? { repo: hub.repo, revision: hub.revision, choice: hub.choice } : args.model ? { model: args.model } : { pick: true }), ...(args.window !== undefined ? { window: args.window } : {}), ...(args.card ? { card: args.card } : {}) } }));
      return { card: placed.line, ...(placed.view ? { card_id: placed.view.id } : {}), next: 'Nothing downloads or starts until the owner presses Download and set up on the card; local_models_status shows what they started.' };
    }),
    local_models_progress: () => localTool(ctx, s.id, 'local_models_progress', async ({ args }) => {
      if (!jobView(ctx, args.id)) throw coded('There is no download or setup with that id now: local_models_status lists the current and last ones.', 'NOT_FOUND');
      await waitWhile(() => jobView(ctx, args.id)?.active === true, args.wait_seconds ?? 10);
      const j = jobView(ctx, args.id);
      if (!j) throw coded('That download or setup is no longer the current or last one.', 'GONE');
      return { ...j.view, ...(j.active ? { next: 'Still under way: call local_models_progress again.' } : {}) };
    }),
    local_models_cancel: () => localTool(ctx, s.id, 'local_models_cancel', async ({ args, session }) => {
      if (jobOf(dataDir, args.id) !== session.id) throw coded('There is no download or setup with that id among the ones you started. A download or setup started from a model card is cancelled on the card or in Local models.', 'NOT_FOUND');
      const j = jobView(ctx, args.id);
      if (!j) throw coded('That download or setup is no longer the current or last one.', 'GONE');
      const kind = (j.view as { kind: string }).kind;
      await recorded<unknown>(ctx, session, 'local_models_cancel', () => (kind === 'setup' ? oneClick().cancel() : lib.setView()?.id === args.id ? lib.cancelSet() : lib.cancelDownload()), () => ({ summary: `cancelled ${kind} ${args.id}.`, payload: { id: args.id } }));
      return jobView(ctx, args.id)?.view ?? { id: args.id, state: 'cancelled' };
    }),
    local_models_start: () => localTool(ctx, s.id, 'local_models_start', async ({ args, session }) => {
      const srv = server(args.server);
      // a launch profile's Start refuses while paused itself; a configured endpoint's start is refused here, in the same words
      if (srv.kind === 'endpoint') refusePaused(ctx, `${srv.name} was not started.`);
      if (srv.kind === 'profile') return profileView(await recorded(ctx, session, 'local_models_start', () => ctx.localProfiles!.start(args.server), (v) => ({ summary: `started ${v.profile.name}.`, payload: { server: args.server } })));
      return endpointView(await recorded(ctx, session, 'local_models_start', () => localServers(ctx).start(args.server), (v) => ({ summary: `started ${v.label}.`, payload: { server: args.server } })));
    }),
    local_models_stop: () => localTool(ctx, s.id, 'local_models_stop', async ({ args, session }) => {
      const srv = server(args.server);
      if (srv.kind === 'profile') return profileView(await recorded(ctx, session, 'local_models_stop', () => ctx.localProfiles!.stop(args.server), (v) => ({ summary: `stopped ${v.profile.name}.`, payload: { server: args.server } })));
      return endpointView(await recorded(ctx, session, 'local_models_stop', () => localServers(ctx).stop(args.server), (v) => ({ summary: `stopped ${v.label}.`, payload: { server: args.server } })));
    }),
    // the card's Add it to my team (2026-11-23, team.ts): one agent, made in this conversation's project, never started
    local_models_add_to_team: () => localTool(ctx, s.id, 'local_models_add_to_team', async ({ args, session }) => {
      // a launch profile's id, its endpoint ("profile-<id>", as the status lists it), or a configured endpoint's id
      const endpoint = /^profile-[a-f0-9]{8}$/.test(args.server) ? args.server : server(args.server).kind === 'profile' ? profileEndpointId(args.server) : args.server;
      const added = await recorded(ctx, session, 'local_models_add_to_team', () => addLocalToTeam(ctx, { endpoint, ...(session.projectId ? { projectId: session.projectId } : {}) }), (v) => ({ summary: `added ${v.teammate.title} to the owner's team.`, payload: { server: args.server, agent: v.teammate.id } }));
      return { agent: { name: clip(added.teammate.title, 120), id: added.teammate.id }, endpoint, model: clip(added.model, 200), window: added.window ?? null, sent: 'nothing', next: 'It is on the owner\'s team, in Agents; its first message, from the owner or a team, starts it.' };
    }),
  };
  return handed.map((n) => tools[n]());
}
