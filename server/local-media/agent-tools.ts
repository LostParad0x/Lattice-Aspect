import path from 'node:path';
import type { AppContext } from '../app.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import type { ToolPicture } from '../agents/managed/contract.js';
import { TOOL_PICTURES, TOOL_PICTURES_MAX, readToolPicture } from '../agents/managed/tool-pictures.js';
import { coded } from '../lib/http.js';
import { clip, gateOf, handedOf, jobOf, localTool, mediaRunOf, ownJob, ownMediaRun, recorded, takesLocalTools, waitWhile, type Turn } from '../local/agent-tools-common.js';
import { fetchActive, speedText, type FetchView, type RecipeFetchPlan } from '../../shared/local-media-fetch.js';
import { studioShare } from './share.js';
import { studioCards } from './component.js';
import { componentShortId } from '../../shared/components.js';
import { readPicture } from './picture.js';
import { ATTACHMENT_ID_RE } from '../../shared/attachments.js';
import { mediaCreateWithPicture, MEDIA_NAMED_FIELDS, MEDIA_SHARE_TOOL, MEDIA_TOOLS, mediaFieldOf, mediaSeedOf, mediaValuesOf, type MediaToolName } from '../../shared/local-agent-tools.js';
import type { MediaNote } from '../../shared/local-media-note.js';
import { bytesText, type Recipe, type RecipeControl } from '../../shared/local-media-recipes.js';
import { plainFailure, type StudioComfy, type StudioItem } from '../../shared/local-media-studio.js';
import type { ManagedAction, ManagedSession } from '../../shared/unified.js';

/**
 * Image and video for agents (2026-11-23; shared/local-agent-tools.ts holds the rule, the words and the inputs). Four of
 * Lattice Aspect's own tools, each answered by Creative Studio's own service (studio.ts), so an agent's run is a Creative
 * Studio run like the owner's: the same recipes and checks, the one start of ComfyUI (quickStart, with every check Start
 * has), the memory guard, the run store, and the gallery, where it shows too.
 *
 * - media_models: studio.report(), read: the recipes (the shipped ones, then the owner's own workflows, as
 *   MediaStudio.recipes() lists them), each with whether the ComfyUI Create uses has its files, its settings with their
 *   ranges and defaults, and ComfyUI's state.
 * - media_create: studio.create({ recipe, values }), the call Create makes, refused with its sentences (no ComfyUI set up,
 *   a file missing, already making one, paused). The tool's fields are the recipe's control ids (prompt and seed reach an
 *   own workflow's description and first seed); an own workflow's other settings go in settings, by the field media_models
 *   gives (node:input). A field the recipe has no control for is refused. Returns at once with the run's id.
 * - media_result: studio.item(id), waiting up to 15 seconds for the end (the tool bridge gives a call 20). Done: each file's
 *   path, and the result drawn in the agent's conversation once (ManagedSessions.noteMedia), its files read through the
 *   Studio's own file route; since 2026-11-23 each finished picture is handed to the agent itself as a picture, the way its
 *   runtime takes one (tool-pictures.ts). Failed: ComfyUI's own words beside the Studio's plain headline; the memory guard said so.
 * - media_cancel: studio.cancel(id), as Cancel.
 * - media_share (sharing what you make, 2026-11-23; share.ts): a run the agent started, into the shared project its
 *   conversation's project is attached to, as the owner's Share to a project… does it: an artifact through Shared projects'
 *   own artifact path and one room message. Handed only with media_create's permissions, a ComfyUI install, and such a
 *   shared project; a conversation made for a shared run (someone else's request) never reaches these tools at all.
 * - media_download (2026-11-23; fetch.ts): the Studio's Download the missing files for a recipe, as the agent's; its
 *   progress is media_models' download, and each recipe there carries download_offer. cancel: true stops one it started.
 *   Handed with local_models_download's need (pc and network) while a ComfyUI install is added.
 * The Creative Studio result (Phase 2, 2026-11-25; component.ts): media_create places a card for its run in the calling
 * conversation and turn, and its result says so in one line (card); a card refused (a cap, the journal sealed) leaves the run
 * going and the line says it was not shown. media_result then draws no journal card of its own for that run (noteMedia is
 * skipped): the card is the run's place in the conversation. No tool, name, description or schema changed for it.
 * An agent follows, cancels and shares only the runs it started (agent-tools-common.ts ownMediaRun). create, result and
 * cancel are handed only while a ComfyUI install is added (none can work without one: media_models says how to add it), and
 * only to an agent whose permissions change things on this PC.
 */

const PREPARING = new Set(['preparing', 'running']);
/** media_create's card line on a turn woken by a Watcher outside source (2026-11-26): no card is placed from it. */
export const OUTSIDE_NO_CARD = 'Not shown to the person as a card: this turn was woken by an outside event, whose work stays in its room. The run goes ahead.';
/** Whether a turn was woken by a Watcher outside source (TeamService.outsideWoken, the test show_question's handing uses). */
const outsideWoken = (ctx: AppContext, a: Turn): boolean => {
  const key = (a as Partial<Pick<ManagedAction, 'key'>>).key;
  try { return !!key && !!ctx.rooms?.teams.outsideWoken({ key }); } catch { return false; }
};
/** The media runs whose card is in a conversation already (session:run), so a later call does not draw it twice. */
const drawn = new Set<string>();

function comfyView(c: StudioComfy): Record<string, unknown> {
  const words: Record<StudioComfy['state'], string> = {
    none: c.detail ?? 'No ComfyUI is set up on this PC yet: the owner adds it under Image and video, Setup. media_create cannot run until then.',
    stopped: c.newProfile ? 'ComfyUI is added and not running: media_create makes its launch profile and starts it.' : `${c.profile ?? 'ComfyUI'} is not running: media_create starts it.`,
    starting: `${c.profile ?? 'ComfyUI'} is starting.`,
    running: c.line ?? `${c.profile ?? 'ComfyUI'} is running.`,
    stopping: `${c.profile ?? 'ComfyUI'} is stopping.`,
    failed: `${c.profile ?? 'ComfyUI'} did not start last time${c.detail ? `: ${c.detail}` : ''}. media_create tries again.`,
  };
  return { state: c.state, ...(c.profile ? { profile: clip(c.profile, 120) } : {}), ...(c.port ? { port: c.port } : {}), says: clip(words[c.state], 600) };
}

/** A setting as media_models gives it: by the field media_create takes (shared/local-agent-tools.ts mediaFieldOf), those not named there in settings. */
function settingView(c: RecipeControl, seed?: RecipeControl): Record<string, unknown> {
  const field = mediaFieldOf(c, seed);
  const where = MEDIA_NAMED_FIELDS.has(field) ? {} : { in: 'settings' };
  const hint = 'hint' in c && c.hint ? { hint: c.hint } : {};
  if (c.kind === 'prompt') return { field, label: c.label, max_chars: c.maxChars, ...(c.default !== undefined ? { default: clip(c.default, 600), left_out: 'its own text is used' } : {}) };
  if (c.kind === 'range') return { field, label: c.label, min: c.min, max: c.max, step: c.step, default: c.default, unit: c.unit, ...where, ...hint };
  if (c.kind === 'choice') return { field, label: c.label, default: c.default, options: c.options.map((o) => ({ id: o.id, label: o.label, ...(o.hint ? { hint: o.hint } : {}) })), ...where, ...hint };
  if (c.kind === 'number') return { field, label: c.label, number: c.number === 'int' ? 'whole' : 'decimal', default: c.default, ...where, ...hint };
  if (c.kind === 'text') return { field, label: c.label, default: clip(c.default, 300), max_chars: c.maxChars, ...where, ...hint };
  if (c.kind === 'toggle') return { field, label: c.label, default: c.default, ...where, ...hint };
  return { field, label: c.label, note: 'a whole number; leave out for a new one each time', ...where };
}

const PHASE_WORDS: Record<string, string> = {
  starting: 'ComfyUI is starting (up to a few minutes, longest the first time); then its model files are checked and the run is sent.',
  checking: 'ComfyUI is running; its model files are being checked, then the run is sent.',
  sending: 'It is being sent to ComfyUI.',
};

function elapsed(item: StudioItem): number {
  if (item.seconds !== undefined) return item.seconds;
  const from = Date.parse(item.requestedAt);
  return Number.isFinite(from) ? Math.max(0, Math.round((Date.now() - from) / 1000)) : 0;
}

function resultView(item: StudioItem, recipe: Recipe | undefined): Record<string, unknown> {
  const failed = item.state === 'failed' ? plainFailure(item.failure) : undefined;
  return {
    run_id: item.id, state: item.state, ...(item.phase ? { phase: item.phase, what_happens: PHASE_WORDS[item.phase] } : {}),
    recipe: item.recipe, kind: item.kind, prompt: clip(item.prompt, 600), settings: item.shown.map((s) => `${s.label} · ${s.value}`),
    elapsed_seconds: elapsed(item), requested_at: item.requestedAt, ...(item.startedAt ? { started_at: item.startedAt } : {}), ...(item.endedAt ? { ended_at: item.endedAt } : {}),
    ...(item.profileName ? { comfyui: clip(item.profileName, 120) } : {}),
    ...(PREPARING.has(item.state) && recipe?.measured ? { expect: recipe.measured } : {}),
    files: item.files.filter((f) => f.kind !== 'other').map((f) => ({ kind: f.kind, filename: clip(f.filename, 260), ...(f.path ? { path: clip(f.path, 1000) } : {}), ...(f.missing ? { missing: clip(f.missing, 300) } : {}) })),
    ...(failed ? { failure: { headline: clip(failed.headline, 400), ...(failed.advice ? { advice: failed.advice } : {}), ...(failed.own ? { comfyui_said: clip(failed.own, 1500) } : {}) }, stopped_by_memory_guard: /^The memory guard ended/.test(item.failure ?? '') } : {}),
    ...(item.detail ? { detail: clip(item.detail, 600) } : {}),
  };
}

/** Download the missing files as media_models and media_download give it: the files, the bytes, the speed, the state. */
export function downloadView(v: FetchView): Record<string, unknown> {
  const cur = v.current !== undefined ? v.files[v.current] : undefined;
  return {
    id: v.id, recipe: v.recipe, state: v.state, ...(cur ? { file: clip(cur.name, 200), file_number: `${v.current! + 1} of ${v.files.length}` } : {}),
    ...(v.step === 'setup' ? { setting_up_comfyui: true } : {}), done: bytesText(v.receivedBytes), total: bytesText(v.totalBytes), ...(v.bytesPerSecond ? { speed: speedText(v.bytesPerSecond) } : {}),
    files: v.files.map((f) => ({ name: clip(f.name, 200), state: f.state, folder: clip(f.dir, 400), ...(f.verified ? { verified: true } : {}) })),
    ...(v.detail ? { detail: clip(v.detail, 500) } : {}),
  };
}

/** What one press would fetch for a recipe, briefly. */
function offerView(p: RecipeFetchPlan): Record<string, unknown> {
  const self = p.files.filter((f) => f.self);
  return {
    files: p.fetchCount, size: bytesText(p.fetchBytes), ...(p.setup ? { needs_the_person: 'No ComfyUI is set up on this PC yet: this model\'s card in Image and video sets it up and downloads the files with the person\'s one click.' } : {}), ...(p.blocked ? { blocked: clip(p.blocked, 300) } : {}),
    ...(self.length ? { get_yourself: self.map((f) => ({ name: clip(f.name, 200), ...(f.dir ? { folder: clip(f.dir, 400) } : { kind: f.folder }), why: clip(f.self, 300) })) } : {}),
  };
}

/**
 * The shared project a conversation belongs to (sharing what you make, 2026-11-23): the one its agent's project is attached
 * to on this PC, while Shared projects run. A conversation made for a shared run never counts (it has its project's tools
 * only, app.ts turnTools), nor one of a project with none.
 */
export function sharedProjectOf(ctx: AppContext, s: Pick<ManagedSession, 'id' | 'projectId'>): string | undefined {
  if (!ctx.collab || !s.projectId) return undefined;
  try { if (ctx.rooms?.sharedRunOf({ sessionId: s.id })) return undefined; } catch { return undefined; }
  let rec: ReturnType<NonNullable<AppContext['collab']>['table']['byLocal']>;
  try { rec = ctx.collab.table.byLocal(s.projectId); } catch { return undefined; }
  return rec && !rec.intent && !rec.forgetting ? rec.sharedProjectId : undefined;
}

/** The media tools a turn is handed (app.ts turnTools): none while the module is off or its runtime takes none of the app's tools. */
export function mediaToolsFor(ctx: AppContext, s: ManagedSession, a: Turn): HostTool[] {
  const media = ctx.localMedia;
  if (!media || !takesLocalTools(s)) return [];
  const gate = gateOf(ctx, s, a);
  let installed = false;
  try { installed = media.report().installs.length > 0; } catch { installed = false; }
  const { handed, notHanded } = handedOf(MEDIA_TOOLS, gate);
  const names: MediaToolName[] = handed.filter((n) => n === 'media_models' || installed);
  // media_share only where it can work: it changes shared state, so it needs what media_create needs, and a shared project
  if (installed && gate.pc && sharedProjectOf(ctx, s)) names.push(MEDIA_SHARE_TOOL);
  const dataDir = ctx.config.dataDir;
  const mine = (id: string, sessionId: string) => { if (mediaRunOf(dataDir, id) !== sessionId) throw coded('There is no media run with that id among the ones you started.', 'NOT_FOUND'); };
  const tools: Record<MediaToolName, () => HostTool> = {
    media_models: () => localTool(ctx, s.id, 'media_models', async () => {
      await media.ensureHardware();
      const r = media.studio.report();
      const pictures = names.includes('media_create') ? ctx.attachments.list('managed', s.id).filter(f => f.image && f.sentIn !== undefined).map(f => ({ id: f.id, name: f.name })) : [];
      return {
        comfyui: comfyView(r.comfy),
        ...(r.card ? { card: { name: clip(r.card.name, 120), ...(r.card.memoryBytes ? { gb: Math.max(1, Math.round(r.card.memoryBytes / 1024 ** 3)) } : {}), ...(r.card.integrated ? { integrated: true } : {}), ...(r.card.sourceNote ? { why: r.card.sourceNote } : {}) } } : {}),
        ...(r.cardNote ? { card_note: r.cardNote } : {}),
        ...(pictures.length ? { attached_pictures: pictures } : {}),
        recipes: r.recipes.map((v) => {
          const missing = v.files.filter((f) => v.missing.includes(f.name));
          const fit = v.recipe.fit;
          return {
            id: v.recipe.id, name: v.recipe.name, kind: v.recipe.kind, summary: v.recipe.summary, ...(v.recipe.needs ? { needs: v.recipe.needs.line } : {}), ...(v.recipe.measured ? { measured: v.recipe.measured } : {}), ...(v.recipe.publisher ? { licence: v.recipe.publisher.licence } : {}),
            ...(fit ? { fit: fit.status, ...(fit.variant ? { file_set: fit.variant } : {}), ...(fit.record ? { fit_record: fit.record } : {}), ...(fit.note ? { fit_note: clip(fit.note, 400) } : {}) } : {}),
            takes_picture: !!v.recipe.picture, ready: v.readiness, ...(v.note ? { readiness_note: clip(v.note, 400) } : {}),
            ...(v.recipe.own ? { own_workflow: { nodes: v.recipe.own.nodes, added_at: v.recipe.own.addedAt } } : {}),
            ...(missing.length ? { missing: missing.map((f) => ({ name: f.name, folder: f.folder, role: f.role, ...(f.bytes ? { size: bytesText(f.bytes) } : {}) })), missing_size: bytesText(missing.reduce((n, f) => n + (f.bytes ?? 0), 0)) } : {}),
            ...(v.fetch ? { download_offer: offerView(v.fetch) } : {}),
            settings: v.recipe.controls.map((c) => settingView(c, mediaSeedOf(v.recipe))),
          };
        }),
        ...(r.current && PREPARING.has(r.current.state) ? { busy: { run_id: r.current.id, recipe: r.current.recipe, state: r.current.state } } : {}),
        ...(r.fetch ? { download: downloadView(r.fetch) } : {}),
        your_tools: names, ...(notHanded.length ? { not_handed: notHanded } : {}), ...(!installed && gate.pc ? { not_handed_until_comfyui: handedOf(MEDIA_TOOLS, gate).handed.filter((n) => n !== 'media_models') } : {}),
      };
    }),
    media_create: () => localTool(ctx, s.id, 'media_create', async ({ args, session, callId }) => {
      await media.ensureHardware();
      // the Studio's own listing: a shipped recipe, or one of the owner's own workflows (MediaStudio.recipes())
      const recipe = media.studio.recipeOf(args.recipe);
      if (!recipe) throw coded('There is no recipe with that id now: media_models lists them. Nothing was started.', 'BAD_REQUEST');
      // the tool's fields by the recipe's control ids, the rest from settings; a setting the recipe does not have is refused,
      // never dropped (shared mediaValuesOf, which the voice's media_create reads too)
      const mapped = mediaValuesOf(recipe, args, ['picture', 'strength']);
      if ('problem' in mapped) throw coded(mapped.problem, 'BAD_REQUEST');
      const values = mapped.values;
      const item = await recorded(ctx, session, 'media_create', () => {
        const request = { recipe: recipe.id, values, strength: args.strength };
        if (args.picture && ATTACHMENT_ID_RE.test(args.picture)) {
          const f = ctx.attachments.get('managed', session.id, args.picture);
          if (!f.image || f.sentIn === undefined) throw coded('Choose a picture sent in this conversation.', 'BAD_REQUEST');
          const picture = readPicture(ctx.attachments.folder('managed', session.id), ctx.attachments.pathOf('managed', session.id, f));
          if (!picture.name.startsWith(f.hash + '.')) throw coded('The attached picture changed on disk.', 'CONFLICT');
          return media.studio.create(request, picture);
        }
        return media.studio.create({ ...request, ...(args.picture ? { picture: { result: args.picture } } : {}) });
      }, (it) => ({ summary: `started ${it.recipeName} (run ${it.id}).`, payload: { run: it.id, recipe: recipe.id } }));
      ownMediaRun(dataDir, item.id, session.id);
      let card: string;
      // a turn woken by a Watcher outside source places no card (2026-11-26, Orion's choice under the safe default, for
      // The owner’s review; docs/DECISIONS.md): its work stays in its room. The run goes ahead as on main.
      if (outsideWoken(ctx, a)) card = OUTSIDE_NO_CARD;
      else {
        try { card = `Shown to the person as Creative Studio result ${componentShortId(studioCards(ctx).place({ sessionId: session.id, item, madeBy: { by: 'agent' }, turn: { actionId: a.id, callId, tool: 'media_create' } }).id)}.`; }
        catch (error) { card = `Not shown to the person as a card (${clip((error as Error).message, 160)}); the run goes ahead.`; }
      }
      return { ...resultView(item, recipe), card, next: 'Call media_result with this run_id to wait for it and get its files.' };
    }, mediaCreateWithPicture),
    media_result: () => localTool(ctx, s.id, 'media_result', async ({ args, session }) => {
      mine(args.run_id, session.id);
      const look = () => media.studio.item(args.run_id);
      if (!look()) throw coded('That run is no longer kept: Creative Studio keeps its newest 200.', 'GONE');
      await waitWhile(() => PREPARING.has(look()?.state ?? ''), args.wait_seconds ?? 10);
      const item = look();
      if (!item) throw coded('That run is no longer kept: Creative Studio keeps its newest 200.', 'GONE');
      const out = resultView(item, media.studio.recipeOf(item.recipe));
      // done with a picture or a video on disk: drawn in this conversation once (the turn that asked)
      const shown = item.files.flatMap((f, index) => (f.kind !== 'other' && f.path && !f.missing ? [{ index, kind: f.kind as 'image' | 'video', filename: f.filename, path: f.path }] : []));
      // a run with a Creative Studio result card is in the conversation already: no journal card of its own (Phase 2)
      let inConversation = drawn.has(`${session.id}:${item.id}`) || studioCards(ctx).cardsOf(session.id, item.id).length > 0;
      if (item.state === 'done' && shown.length && !inConversation) {
        const note: MediaNote = { runId: item.id, recipe: item.recipe, recipeName: item.recipeName, kind: item.kind, prompt: item.prompt, ...(item.seconds !== undefined ? { seconds: item.seconds } : {}), files: shown };
        inConversation = !!ctx.agents.managed?.noteMedia(session.id, a.id, note);
        if (inConversation) drawn.add(`${session.id}:${item.id}`);
      }
      // a finished picture is handed to the agent itself (2026-11-23, tool-pictures.ts): each read through the Studio's own
      // file check (fileOnDisk: the install's output folder, a plain file), then checked again where it is read; a video
      // has no picture to hand (Creative Studio makes no poster frame), so its result is as it was
      const pictures: ToolPicture[] = [], problems: string[] = [];
      if (item.state === 'done') for (const f of shown.filter((x) => x.kind === 'image')) {
        if (pictures.length >= TOOL_PICTURES_MAX) { problems.push(`${f.filename} is not attached: a result carries at most ${TOOL_PICTURES_MAX} pictures.`); continue; }
        let at: { path: string };
        try { at = media.studio.fileOnDisk(item.id, f.index); } catch (error) { problems.push(`${f.filename} is not attached: ${clip((error as Error).message, 200)}`); continue; }
        const p = readToolPicture(at.path, path.dirname(at.path), f.filename);
        if ('problem' in p) problems.push(p.problem); else pictures.push(p);
      }
      return {
        ...out, ...(item.state === 'done' ? { shown_in_conversation: inConversation } : PREPARING.has(item.state) ? { next: 'Not finished yet: call media_result again.' } : {}),
        ...(pictures.length ? { attached_pictures: pictures.map((p) => p.name) } : {}), ...(problems.length ? { pictures_not_attached: problems } : {}),
        ...(pictures.length ? { [TOOL_PICTURES]: pictures } : {}),
      };
    }),
    media_cancel: () => localTool(ctx, s.id, 'media_cancel', async ({ args, session }) => {
      mine(args.run_id, session.id);
      const item = await recorded(ctx, session, 'media_cancel', () => media.studio.cancel(args.run_id), () => ({ summary: `cancelled run ${args.run_id}.`, payload: { run: args.run_id } }));
      return resultView(media.studio.item(args.run_id) ?? item, media.studio.recipeOf(item.recipe));
    }),
    // Download the missing files (fetch.ts): the owner's press, as the agent's; its progress is media_models' download
    media_download: () => localTool(ctx, s.id, 'media_download', async ({ args, session }) => {
      await media.ensureHardware();
      const recipe = media.studio.recipeOf(args.recipe);
      if (!recipe) throw coded('There is no recipe with that id now: media_models lists them. Nothing was downloaded.', 'BAD_REQUEST');
      if (args.cancel) {
        const now = media.fetcher.view();
        if (!now || !fetchActive(now) || now.recipe !== recipe.id || jobOf(dataDir, now.id) !== session.id) throw coded(`No download of ${recipe.model}'s files that you started is running.`, 'NOT_FOUND');
        const v = await recorded(ctx, session, 'media_download', () => media.fetcher.cancel(), () => ({ summary: `cancelled the download of ${recipe.model}'s files.`, payload: { download: now.id, recipe: recipe.id, cancel: true } }));
        return downloadView(v);
      }
      const v = await recorded(ctx, session, 'media_download', () => media.fetcher.start({ recipe: recipe.id }, { kind: 'agent', sessionId: session.id, name: session.title || 'An agent' }), (x) => ({ summary: `started downloading ${recipe.model}'s missing files (${bytesText(x.totalBytes)}).`, payload: { download: x.id, recipe: recipe.id } }));
      ownJob(dataDir, v.id, session.id);
      return { ...downloadView(v), next: 'Follow it with media_models (its download); the recipe turns ready when every file is in.' };
    }),
    // a run this agent made, into the shared project its conversation belongs to (share.ts does what the owner's press does)
    media_share: () => localTool(ctx, s.id, 'media_share', async ({ args, session }) => {
      mine(args.run_id, session.id);
      const projectId = sharedProjectOf(ctx, session);
      if (!projectId) throw coded('This conversation\'s project is not a shared project on this PC, so there is nowhere to share it. Nothing was shared.', 'FORBIDDEN');
      const r = await recorded(ctx, session, 'media_share', () => studioShare(ctx).share(args.run_id, { projectId, by: { kind: 'agent', sessionId: session.id, name: session.title || 'An agent' } }), (v) => ({ summary: `shared run ${args.run_id} to ${v.projectName} as ${v.path}.`, payload: { run: args.run_id, sharedProject: v.projectId, artifact: v.artifactId } }));
      return {
        shared_to: clip(r.projectName, 200), artifact_id: r.artifactId, path: clip(r.path, 300), durability: r.durability, message_posted: !!r.messageId,
        ...(r.messageProblem ? { message_problem: clip(r.messageProblem, 400) } : {}), ...(r.auto ? { already_shared_by: 'the owner\'s choice for that project' } : {}),
        note: 'Every member who may see that project now sees this artifact and the one message; it stays there.',
      };
    }),
  };
  return names.map((n) => tools[n]());
}
