import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import { ATTACHMENT_LIMITS } from '../../shared/attachments.js';
import { MEDIA_ID } from '../../shared/local-media.js';
import { SHARED_PROJECT_ID_RE } from '../../shared/collab/ids.js';
import { WORKFLOW_REQUEST_MAX } from './generate.js';
import { studioShare } from './share.js';
import { studioCards } from './component.js';

/**
 * Image and video, the engine half (cockpit plan M1, 2026-11-22; service.ts, docs/LOCAL-MEDIA.md):
 *   GET  /api/local-media                          the installs, the profiles with their state, command, health and log's
 *                                                  last lines, the memory floor and the guard. Reads files and state only.
 *   POST /api/local-media/installs                 { folder, python? }: add the ComfyUI installs found in that folder (nothing
 *                                                  is run; a manual install needs its Python)
 *   POST /api/local-media/installs/:id/read        record an install as it is now (after an update)
 *   POST /api/local-media/installs/:id/remove      forget an install (its files are not touched)
 *   POST /api/local-media/profiles                 add a profile; POST /api/local-media/profiles/:id changes one
 *   POST /api/local-media/profiles/:id/delete      remove one
 *   POST /api/local-media/profiles/:id/start       run its argument list (no shell), refused while paused, on a card another
 *                                                  server holds, on a port in use or when the install's files changed
 *   POST /api/local-media/profiles/:id/stop        end the ComfyUI this service started for it, and nothing else
 *   POST /api/local-media/profiles/:id/health      one GET /system_stats on 127.0.0.1
 *   POST /api/local-media/settings                 { memoryFloorGiB }: the memory guard's floor
 *   POST /api/local-media/quick-start              { profile? }: one press (the Advanced Workflow Editor's card): start that
 *                                                  profile, else the first that can start, else a new one made for the first
 *                                                  install (service.ts quickStart), with every check Start has
 * The Generate tab (cockpit plan M3, 2026-11-22; generate.ts):
 *   GET  /api/local-media/generate                 the workflows with their settings, the last 20 runs, the ComfyUI that may
 *                                                  generate now. Reads files and state only.
 *   POST /api/local-media/workflows                { name, workflow: <its text in API format> }: add a workflow (read as data)
 *   POST /api/local-media/workflows/:id            { name?, settings? }: rename it, or choose the settings its form exposes
 *   POST /api/local-media/workflows/:id/delete     forget it
 *   POST /api/local-media/runs                     { profile, workflow, values?, limitMin? }: send it to that ComfyUI's
 *                                                  POST /prompt on 127.0.0.1, then follow its history; one run per ComfyUI
 *   POST /api/local-media/runs/:id/cancel          ask that ComfyUI to interrupt the run and take it out of its queue
 *   GET  /api/local-media/runs/:id/view            ?filename=&subfolder=&type= : one file the run's history named, through
 *                                                  ComfyUI's own GET /view, streamed with a size cap; nothing else
 * Creative Studio (2026-11-22; studio.ts):
 *   GET  /api/local-media/studio                   the recipes with whether ComfyUI has their files, the ComfyUI Create uses,
 *                                                  what Create is doing, the results. Reads files and state only.
 *   POST /api/local-media/studio/create            { recipe, values }: start ComfyUI first when none of ours runs, check its
 *                                                  model files, then send the recipe's graph (a run of the store above)
 *   POST /api/local-media/studio/check             ask the running ComfyUI which model files it has now
 *   POST /api/local-media/studio/fetch             { recipe }: download that recipe's missing model files that have a pinned
 *                                                  source into the ComfyUI model folders (fetch.ts); the progress is the
 *                                                  report's `fetch`, kept on the service, so a reload finds it
 *   POST /api/local-media/studio/fetch/cancel      stop it; the part of the file it was on is kept for the next press
 *   GET  /api/local-media/studio/results/:id       ?recipe=&session= : one run as a Creative Studio result card reads it (Phase 2,
 *                                                  component.ts; StudioResultLive): the run or none, the ComfyUI, whether its
 *                                                  recipe is listed ready and whether Make again would go; recipe names the
 *                                                  card's recipe for a run Creative Studio no longer has; session the card's
 *                                                  conversation, for whether Share can be offered there. Reads only.
 *   POST /api/local-media/studio/results/:id/cancel  end an attempt not yet sent, or interrupt the run
 *   POST /api/local-media/studio/results/:id/remove  forget a result's record (its file stays on disk)
 *   GET  /api/local-media/studio/results/:id/file  ?i= : one of a result's files, read from disk in its install's output
 *                                                  folder (no link, at most 512 MB, a Range honoured); nothing else
 * Find it, or install it (2026-11-23; find.ts, comfy-install.ts):
 *   GET  /api/local-media/find                     the scan's last result (kept for this run of the service) and the
 *                                                  install's plan and progress. Reads state only: never scans or asks GitHub.
 *   POST /api/local-media/find                     look for ComfyUI on this PC now: reading only, bounded, one powershell.exe
 *                                                  (the panel's first showing with no ComfyUI known, and Look again)
 *   POST /api/local-media/comfy-install/check      what a press will install: the card, the release (one read of GitHub's
 *                                                  release list), where it goes and the room
 *   POST /api/local-media/comfy-install/start      { tag }: download and install the release the card showed
 *   POST /api/local-media/comfy-install/cancel     stop it at whatever step it is; the download is kept
 * Use this one is POST /api/local-media/installs with the folder found, exactly as the Add a folder form sends it.
 * Workflows from the Advanced Workflow Editor into Creative Studio (2026-11-23; from-editor.ts):
 *   GET  /api/local-media/editor/runs              ?profile= : that running ComfyUI's newest runs, from its own GET
 *                                                  /history?max_items=8 (and how many it holds, from GET /queue)
 *   GET  /api/local-media/editor/runs/:id/view     ?profile=&i= : a picture or a video that run saved, only a file its
 *                                                  history names, through ComfyUI's own GET /view
 *   POST /api/local-media/editor/add               { profile, promptId, name }: that run's graph, read from ComfyUI's history
 *                                                  again, kept as one of the owner's own workflows (a model in the Studio)
 * Sharing what you make (2026-11-23; share.ts):
 *   GET  /api/local-media/studio/share             the shared projects this PC belongs to, the per-project choice, what was
 *                                                  shared where. Reads state only.
 *   POST /api/local-media/studio/results/:id/share { projectId, file? }: the result's picture or video into that project as
 *                                                  an artifact, through Shared projects' own artifact path, with one room message
 *   POST /api/local-media/studio/share/auto        { projectId | null }: share what is made from now on to that project, or stop
 *   Both POSTs answer 403 through the remote door: sharing widens who sees the owner's work.
 * Every POST holds the page key (the app's originGuard), this start's approval token and the app's Origin.
 */
export function registerLocalMediaRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  const media = () => { if (!ctx.localMedia) throw coded('ComfyUI is not available in this service.', 'UNAVAILABLE'); return ctx.localMedia; };
  const id = (what: string) => (c: Context) => { const v = c.req.param('id') ?? ''; if (!MEDIA_ID.test(v)) throw coded(`There is no ComfyUI ${what} with that id.`, 'NOT_FOUND'); return v; };
  const install = id('install'), profile = id('profile');
  const object = async (c: Context) => { const b = await c.req.json().catch(() => undefined) as unknown; if (!b || typeof b !== 'object' || Array.isArray(b)) throw coded('Send a JSON object.', 'BAD_REQUEST'); return b as Record<string, unknown>; };
  api.get('/local-media', wrap(() => media().report()));
  api.post('/local-media/installs', wrap(async c => media().addInstalls(await object(c)), true));
  api.post('/local-media/installs/:id/read', wrap(c => media().readAgain(install(c)), true));
  api.post('/local-media/installs/:id/remove', wrap(c => media().removeInstall(install(c)), true));
  api.post('/local-media/profiles', wrap(async c => media().createProfile(await object(c)), true));
  api.post('/local-media/profiles/:id', wrap(async c => media().updateProfile(profile(c), await object(c)), true));
  api.post('/local-media/profiles/:id/delete', wrap(c => media().removeProfile(profile(c)), true));
  api.post('/local-media/profiles/:id/start', wrap(c => media().start(profile(c)), true));
  api.post('/local-media/profiles/:id/stop', wrap(c => media().stop(profile(c)), true));
  api.post('/local-media/profiles/:id/health', wrap(c => media().health(profile(c)), true));
  api.post('/local-media/settings', wrap(async c => media().setFloor((await object(c)).memoryFloorGiB), true));
  api.post('/local-media/quick-start', wrap(async c => media().quickStart(await object(c)), true));
  // find it, or install it (2026-11-23)
  api.get('/local-media/find', wrap(() => media().finder()));
  api.post('/local-media/find', wrap(async () => { await media().scan(); return media().finder(); }, true));
  api.post('/local-media/comfy-install/check', wrap(async c => { const b = await object(c); await media().installer.check(b.fresh === true); return media().finder(); }, true));
  api.post('/local-media/comfy-install/start', wrap(async c => { media().installer.start(await object(c)); return media().finder(); }, true));
  api.post('/local-media/comfy-install/cancel', wrap(async () => { await media().installer.cancel(); return media().finder(); }, true));
  const gen = () => media().generate;
  const workflow = id('workflow'), run = id('run');
  api.get('/local-media/generate', wrap(() => gen().report()));
  api.post('/local-media/workflows', wrap(async c => gen().addWorkflow(await capped(c, WORKFLOW_REQUEST_MAX)), true));
  api.post('/local-media/workflows/:id', wrap(async c => gen().updateWorkflow(workflow(c), await capped(c, 256 * 1024)), true));
  api.post('/local-media/workflows/:id/delete', wrap(c => gen().removeWorkflow(workflow(c)), true));
  api.post('/local-media/runs', wrap(async c => gen().startRun(await capped(c, 2 * 1024 * 1024)), true));
  api.post('/local-media/runs/:id/cancel', wrap(c => gen().cancel(run(c)), true));
  /** A file of a run: authorized as reads are (the page key), only the three values the run's history named. */
  api.get('/local-media/runs/:id/view', async c => {
    try { return await gen().view(run(c), { filename: c.req.query('filename'), subfolder: c.req.query('subfolder'), type: c.req.query('type') }, c.req.header('range')); }
    catch (error) { return fail(c, error); }
  });
  // Creative Studio (2026-11-22; studio.ts)
  const studio = () => media().studio;
  const result = id('result');
  api.get('/local-media/studio', wrap(async c => { await media().ensureHardware(); return media().studioReport(c.req.query('on')); }));
  api.get('/local-media/studio/compute/targets', wrap(async () => ({ enabled: studio().isComputeEnabled(), targets: await studio().computeTargets() })));
  api.post('/local-media/studio/compute/preview', wrap(async c => ({ preview: await studio().previewCompute(await capped(c, 8 * 1024)) }), true));
  api.post('/local-media/studio/create', wrap(async c => { await media().ensureHardware(); const b = await capped(c, Math.ceil(ATTACHMENT_LIMITS.nativeImageBytes / 3) * 4 + 64 * 1024); return media().studioOn((b as { on?: unknown } | undefined)?.on).create(b, undefined, { ownerApprovalId: c.req.header('x-agentic-os-approval') ?? undefined }); }, true));
  api.post('/local-media/studio/check', wrap(async c => { await media().ensureHardware(); const on = c.req.query('on'); await media().studioOn(on).check(); return media().studioReport(on); }, true));
  // Download the missing files (2026-11-23; fetch.ts): the progress is in GET /local-media/studio (fetch)
  api.post('/local-media/studio/fetch', wrap(async c => { await media().ensureHardware(); const b = await capped(c, 4 * 1024); await media().startFetch(b); return media().studioReport((b as { on?: unknown } | undefined)?.on); }, true));
  api.post('/local-media/studio/fetch/cancel', wrap(async c => { const on = c.req.query('on'); await media().cancelFetch(on); return media().studioReport(on); }, true));
  api.get('/local-media/studio/results/:id', wrap(c => {
    media();
    const r = c.req.query('recipe'), s = c.req.query('session');
    return studioCards(ctx).live(result(c), r && r.length <= 120 ? r : undefined, { ...(s && /^[a-f0-9]{32}$/.test(s) ? { sessionId: s } : {}), door: !!c.get('listener')?.door });
  }));
  api.post('/local-media/studio/results/:id/cancel', wrap(c => media().studioWith(result(c)).cancel(result(c)), true));
  api.post('/local-media/studio/results/:id/remove', wrap(c => media().studioWith(result(c)).remove(result(c)), true));
  /** A result's file, read from disk: authorized as reads are (the page key), only a file a Studio run's history named. */
  api.get('/local-media/studio/results/:id/file', async c => {
    try { return await studio().file(result(c), c.req.query('i'), c.req.header('range')); }
    catch (error) { return fail(c, error); }
  });
  api.get('/local-media/studio/results/:id/picture', c => {
    try {
      const p = studio().savedPicture(result(c));
      return new Response(new Uint8Array(p.bytes), { headers: { 'Content-Type': p.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
    } catch (error) { return fail(c, error); }
  });
  // workflows from the Advanced Workflow Editor into Creative Studio (2026-11-23; from-editor.ts)
  const editor = () => media().fromEditor;
  api.get('/local-media/editor/runs', wrap(c => editor().list(c.req.query('profile'))));
  /** A run's picture or video: authorized as reads are (the page key), only a file that run's history names. */
  api.get('/local-media/editor/runs/:id/view', async c => {
    try { return await editor().view(c.req.query('profile'), c.req.param('id'), c.req.query('i'), c.req.header('range')); }
    catch (error) { return fail(c, error); }
  });
  api.post('/local-media/editor/add', wrap(async c => editor().add(await capped(c, 16 * 1024)), true));
  // Sharing what you make (2026-11-23; share.ts): what widens who sees the owner's work is the PC's only, as Shared projects'
  // own share and invite are (docs/collab/DEVELOPER-GUIDE.md, "Authorization"); through the remote door it is only read
  const onPc = (c: Context) => { if (c.get('listener')?.door) throw coded('Share to a project in Lattice Aspect on the PC, because it changes who sees your work. Through remote access you can see what is shared.', 'FORBIDDEN'); };
  const shares = () => { media(); return studioShare(ctx); };
  api.get('/local-media/studio/share', wrap(() => shares().report()));
  api.post('/local-media/studio/results/:id/share', wrap(async c => {
    onPc(c);
    const runId = result(c);
    const b = await capped(c, 4 * 1024);
    if (typeof b.projectId !== 'string' || !SHARED_PROJECT_ID_RE.test(b.projectId)) throw coded('Choose a shared project.', 'BAD_REQUEST');
    if (b.file !== undefined && !(Number.isInteger(b.file) && (b.file as number) >= 0 && (b.file as number) < 1000)) throw coded('file is the place of one of the result\'s files.', 'BAD_REQUEST');
    return shares().share(runId, { projectId: b.projectId, ...(b.file !== undefined ? { file: b.file as number } : {}), by: { kind: 'owner' } });
  }, true));
  api.post('/local-media/studio/share/auto', wrap(async c => {
    onPc(c);
    const b = await capped(c, 4 * 1024);
    if (b.projectId !== null && (typeof b.projectId !== 'string' || !SHARED_PROJECT_ID_RE.test(b.projectId))) throw coded('projectId is a shared project\'s id, or null to turn it off.', 'BAD_REQUEST');
    return shares().setAuto(b.projectId as string | null);
  }, true));
}

/** A JSON object body, read up to `max` bytes (a larger one is refused before it is parsed). */
async function capped(c: Context, max: number): Promise<Record<string, unknown>> {
  const said = Number(c.req.header('content-length') ?? NaN);
  const big = () => coded(`The request is larger than ${Math.round(max / 1024 / 1024 * 10) / 10} MB, the most this takes.`, 'TOO_LARGE');
  if (Number.isFinite(said) && said > max) throw big();
  const reader = c.req.raw.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => undefined); throw big(); }
    chunks.push(value);
  }
  let b: unknown;
  try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw coded('Send a JSON object.', 'BAD_REQUEST'); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw coded('Send a JSON object.', 'BAD_REQUEST');
  return b as Record<string, unknown>;
}
