import type { Context, Hono } from 'hono';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import type { VoiceService } from '../service.js';
import { talkPathsIn, talkPatchSchema, type VoiceTalkPatch } from '../settings.js';
import { SPEECH_ENGINES, TALK_BRAIN_RUNTIMES, type TalkBrainRuntime, type VoiceSettings } from '../../../shared/voice.js';
import { pickVoiceCard } from '../../../shared/voice-setup.js';
import type { TalkEndpointsView, TalkLocalEndpoint, TalkModelsView, VoiceTalkView } from '../../../shared/voice-talk-settings.js';
import type { LocalEndpointConfig } from '../../local/endpoints.js';
import { probeLocalServer } from './brain/local.js';
import { RUNTIME_NAME } from '../../../shared/identity.js';
import { brains as serviceBrains, type BrainRegistry } from './brain/registry.js';
import { brainChoices, checkTalk, defaultCheckDeps, listVoices, type TalkCheckDeps } from './talk-check.js';

/**
 * The Voice talk module's routes (2026-11-17; qa/voice-proof/BUILD-PLAN.md, packages P0 and I). Registered only while
 * the module is on; while it is off each answers 404 MODULE_OFF (server/modules/registry.ts). Settings are kept in
 * data/voice/settings.json beside the Voice module's (no secret there). A change needs what every change needs: the
 * app's own Origin and this start's approval token. Program and model paths change on the PC only, never through the
 * remote door. Read at each request, so registering touches nothing.
 *
 * - GET /voice/talk/settings, PATCH /voice/talk/settings: VoiceTalkView. A change that cannot work is refused before it
 *   is saved, in plain words: a runtime with no brain yet, and ElevenLabs, which is not available yet (the owner dropped
 *   it for now, 2026-11-17). Its settings stay in the shape, dormant: nothing offers them and nothing can change them.
 * - GET /voice/talk/check: TalkCheck, each part's readiness (talk-check.ts). Starts no brain and loads no model; it may
 *   reach the speech server on this PC's loopback address.
 * - GET /voice/talk/voices: TalkVoicesView, the configured engine's voices for the picker.
 * - GET /voice/talk/models?runtime=codex|claude: TalkModelsView, every model that runtime's CLI lists, for the brain's model
 *   picker (2026-11-17, the owner: "Make sure every model is available"). The brain's own runtime is asked (brain/registry.ts
 *   models(): Codex's model/list, the models Claude Code names at its start), with a call's launch and no message sent, kept
 *   a minute, and handed on with no row left out. Until 2026-12-25 it was the managed sessions' catalog, which answers only
 *   once an account was chosen in New agent; a call needs no such choice, so on a new install the picker had no list and
 *   asked for the model to be typed (the owner: "That is not acceptable for a public beta"). Asking may start the CLI, so it is
 *   here and never in the check, which starts nothing. Through the remote door it answers as on the PC: the brain's model
 *   and effort are not paths. For the local brain (2026-11-23) it is the models its chosen server lists.
 * - GET /voice/talk/endpoints: TalkEndpointsView, the servers of Local models' list for the local brain's picker, each read
 *   on this PC (its models and window), starting nothing. A change naming a server the list does not hold is refused.
 */
const NO_ELEVENLABS = 'ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.';
export const OFFERED_ENGINES = SPEECH_ENGINES.filter((e) => e !== 'elevenlabs');

/** Every model the runtime listed, or why there is no list, in plain words. */
export async function talkModels(runtime: TalkBrainRuntime, brains: Pick<BrainRegistry, 'models'>): Promise<TalkModelsView> {
  const name = RUNTIME_NAME[runtime] ?? runtime;
  try {
    const models = await brains.models(runtime);
    return { runtime, models, problem: models.length ? null : `${name} listed no models.` };
  } catch (error) {
    const why = (error as Error).message.trim().slice(0, 400);
    return { runtime, models: [], problem: `${name}’s models could not be listed. ${why}${/[.!?]$/.test(why) ? '' : '.'}` };
  }
}

/** The servers of Local models' list as the local brain's picker shows them: each read on this PC, side by side, starting
 * nothing (brain/local.ts probeLocalServer: no key, no redirect). */
export async function talkEndpoints(list: readonly LocalEndpointConfig[], localModels: boolean, probe: typeof probeLocalServer = probeLocalServer): Promise<TalkEndpointsView> {
  const endpoints = await Promise.all(list.slice(0, 12).map(async (e): Promise<TalkLocalEndpoint> => {
    const host = (() => { try { return new URL(e.baseUrl).host; } catch { return e.baseUrl.slice(0, 60); } })();
    const p = await probe(e);
    if (!p.ok) return { id: e.id, label: e.label, host, running: false, models: [], problem: p.problem };
    return { id: e.id, label: e.label, host: p.host, running: true, models: p.models, ...(p.window ? { window: p.window } : { problem: `${e.label} did not say how long a context window it serves, so the voice cannot use it.` }) };
  }));
  return { endpoints, localModels };
}

/** The local brain's models: the ones its chosen server lists, or why there are none. */
async function localModels(endpoint: LocalEndpointConfig | undefined): Promise<TalkModelsView> {
  if (!endpoint) return { runtime: 'local', models: [], problem: 'Choose the local model server first; its models are listed here then.' };
  const p = await probeLocalServer(endpoint);
  if (!p.ok) return { runtime: 'local', models: [], problem: `${p.problem} Its models are listed while it runs.` };
  return { runtime: 'local', models: p.models.map((id) => ({ id, label: id, efforts: [], images: false })), problem: p.models.length ? null : `${endpoint.label} lists no model.` };
}

export function registerTalkRoutes(api: Hono, ctx: AppContext, deps: Partial<TalkCheckDeps> = {}): void {
  const voice = (): VoiceService => { if (!ctx.voice) throw coded('Voice is not running in this service.', 'UNAVAILABLE'); return ctx.voice; };
  // the Local models list is read at each request, through the voice service (the list New agent offers)
  const check: TalkCheckDeps = { ...defaultCheckDeps(deps.brains ?? serviceBrains), localEndpoints: () => ctx.voice?.localEndpoints() ?? [], audioUrl: () => ctx.voice?.audioHost().status().url, ...deps };
  const listReady = async () => { await ctx.voice?.localRoutesReady; return check.localEndpoints?.() ?? []; };
  const view = async (s: VoiceSettings, door: boolean): Promise<VoiceTalkView> => {
    const cards = await voice().readDetectedCards().catch(() => []);
    const recommendedCard = (pickVoiceCard(cards, 'speechcpp') ?? pickVoiceCard(cards))?.name;
    const speechServer = voice().speechServerView();
    return {
      path: s.path, talk: s.talk, viaDoor: door, brains: brainChoices(check.brains), engines: [...OFFERED_ENGINES],
      ...(cards.length ? { cards } : {}), ...(recommendedCard ? { recommendedCard } : {}), ...(speechServer ? { speechServer } : {}),
    };
  };
  const wrap = (fn: (c: Context, door: boolean) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c, !!c.get('listener')?.door));
    } catch (error) {
      return fail(c, error);
    }
  };
  /** What a change may not do, said before anything is saved. */
  const refuse = async (patch: VoiceTalkPatch, door: boolean) => {
    if (door && talkPathsIn(patch).length) throw coded('Program and model paths can only be changed on the PC.', 'FORBIDDEN');
    if (patch.speech?.engine === 'elevenlabs' || patch.speech?.elevenlabs !== undefined) throw coded(NO_ELEVENLABS, 'UNAVAILABLE');
    const runtime = patch.brain?.runtime;
    if (runtime && !check.brains.get(runtime)) {
      const can = brainChoices(check.brains).filter((b) => b.available).map((b) => b.name);
      throw coded(`${brainChoices(check.brains).find((b) => b.id === runtime)?.name ?? runtime} cannot be a voice call's brain yet.${can.length ? ` Choose ${can.join(' or ')}.` : ''}`, 'UNAVAILABLE');
    }
    // the local brain talks only to a server Local models' list holds: one it does not hold is never saved
    if (patch.brain?.endpoint && !(await listReady()).some((e) => e.id === patch.brain!.endpoint)) throw coded('That server is not in Local models’ list now. Start it in Local models, then choose it.', 'NOT_FOUND');
  };

  api.get('/voice/talk/settings', wrap((_c, door) => view(voice().settings.get(), door)));
  api.patch('/voice/talk/settings', wrap(async (c, door) => {
    const patch = await body(c, talkPatchSchema);
    await refuse(patch, door);
    return view(voice().settings.updateTalk(patch), door);
  }, true));
  api.post('/voice/talk/speech/unload', wrap((c, door) => voice().unloadSpeechServer({ door, ...(c.get('listener')?.device ? { deviceId: c.get('listener')!.device!.id } : {}) }), true));
  api.get('/voice/talk/check', wrap(async () => { await listReady(); return checkTalk(voice().settings.get().talk, check); }));
  api.get('/voice/talk/endpoints', wrap(async () => talkEndpoints(await listReady(), ctx.modules?.on('local-models') !== false)));
  api.get('/voice/talk/voices', wrap(() => listVoices(voice().settings.get().talk.speech, check)));
  api.get('/voice/talk/voice-sample', (c) => {
    try {
      const p = c.req.query('path') ?? '';
      const wav = voice().setup.voiceSample(p);
      return new Response(new Uint8Array(wav), { status: 200, headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } });
    } catch (error) {
      return fail(c, error);
    }
  });
  api.get('/voice/talk/kokoro-sample', async (c) => {
    try {
      const speaker = c.req.query('speaker') ?? 'af_heart';
      const wav = await voice().setup.kokoroSample(speaker);
      return new Response(new Uint8Array(wav), { status: 200, headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } });
    } catch (error) {
      return fail(c, error);
    }
  });
  api.get('/voice/talk/models', wrap((c) => {
    const asked = c.req.query('runtime') ?? '';
    const runtime = asked === '' ? voice().settings.get().talk.brain.runtime : (TALK_BRAIN_RUNTIMES as readonly string[]).includes(asked) ? asked as TalkBrainRuntime : undefined;
    if (!runtime) throw coded(`${JSON.stringify(asked.slice(0, 40))} is not a runtime a voice call's brain can be.`, 'BAD_REQUEST');
    // the local brain's models are its server's, never the Local agents' catalog
    if (runtime === 'local') return listReady().then((list) => localModels(list.find((e) => e.id === voice().settings.get().talk.brain.endpoint)));
    return talkModels(runtime, check.brains);
  }));
}
