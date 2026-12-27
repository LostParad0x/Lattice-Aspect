import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import type { Viewer } from './call.js';
import type { VoiceService } from './service.js';
import { settingsPatchSchema } from './settings.js';
import { sameKey } from '../lib/page-key.js';
import { createSingleUseOwnerApproval } from '../orchestration/v2/owner-verifier.js';
import { VOICE_PATHS } from '../../shared/voice.js';

/**
 * Voice routes (2026-10-29; on the ChatGPT subscription since 2026-11-02). Every change needs what every other change in
 * the app needs: the app's own Origin for the listener it came in on and the per-boot approval token; through the remote
 * door the device must be paired (the door refuses everything else before this). Settings change on the PC or from a
 * paired device (rule 6). There is no key: the Codex CLI's own sign-in carries the call. A call is driven only by the
 * page that started it (x-agentic-os-voice-page), which also forwards the call's data-channel events and reports the
 * relay items it sent; this PC or the device that started it may also end it and confirm.
 */
const pageId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const callId = z.string().regex(/^vc_[a-f0-9]{16}$/);
const uiContext = z.object({
  workspace: z.object({ id: z.string().max(80), name: z.string().max(160), projectId: z.string().max(80).optional(), teamId: z.string().max(80).optional() }).strict().optional(),
  selectedProjectId: z.string().max(80).optional(),
  focusedTeamId: z.string().max(80).optional(),
  focusedTaskId: z.string().max(80).optional(),
  focusedConversation: z.object({ managedId: z.string().max(80).optional(), sessionKey: z.string().max(200).optional() }).strict().optional(),
  openPanels: z.array(z.string().max(40)).max(40).optional(),
}).strict();
const pageEvent = z.object({
  seq: z.number().int().min(-1).max(2_000_000_000),
  t: z.number().min(0).max(24 * 3600_000),
  type: z.string().regex(/^[a-z_.]{1,64}$/),
  body: z.record(z.unknown()).refine((b) => JSON.stringify(b).length <= 24 * 1024, 'event too large'),
}).strict();
const planSchema = z.object({ calls: z.array(z.object({ name: z.string().max(40), args: z.record(z.unknown()) }).strict()).max(6), text: z.string().max(2000).optional() }).strict();

export function registerVoiceRoutes(api: Hono, ctx: AppContext): void {
  // the Voice module's routes (upgrade plan 5.2, voice/module.ts): registered only while it is on, when the service exists;
  // read at each request, so registering them touches nothing (the registry also runs this to note the paths)
  const voice = (): VoiceService => { if (!ctx.voice) throw coded('Voice is not running in this service.', 'UNAVAILABLE'); return ctx.voice; };
  api.use('/voice/*', bodyLimit({ maxSize: 96 * 1024, onError: (c) => c.json({ error: 'Request exceeds 96 KiB.', code: 'TOO_LARGE' }, 413) }));
  const viewer = (c: Context): Viewer & { deviceName?: string } => {
    const l = c.get('listener');
    const raw = c.req.header('x-agentic-os-voice-page');
    const page = raw && pageId.safeParse(raw).success ? raw : undefined;
    return { door: !!l?.door, ...(l?.device ? { deviceId: l.device.id, deviceName: l.device.name } : {}), ...(page ? { pageId: page } : {}) };
  };
  const wrap = (fn: (c: Context, v: Viewer & { deviceName?: string }) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c, viewer(c)));
    } catch (error) {
      return fail(c, error);
    }
  };
  const id = (c: Context) => {
    const parsed = callId.safeParse(c.req.param('id'));
    if (!parsed.success) throw coded('Call not found.', 'NOT_FOUND');
    return parsed.data;
  };
  const needPage = (v: Viewer) => {
    if (!v.pageId) throw coded('This page has no voice identity. Reload it.', 'BAD_REQUEST');
    return v.pageId;
  };

  // the Hermes key's state comes from decrypting it at start, in the background: the status answers at once with the state
  // so far (`checking` until that has finished), never waiting on PowerShell (FIX1)
  api.get('/voice/status', wrap((_c, v) => voice().status(v)));
  api.patch('/voice/settings', wrap(async (c, v) => voice().updateSettings(v, await body(c, settingsPatchSchema)), true));
  // Hermes (Tier 1): the api-server key the owner gives (kept with DPAPI, never returned), and what Hermes reports it can do
  api.put('/voice/hermes/key', wrap(async (c, v) => voice().saveHermesKey(v, (await body(c, z.object({ key: z.string().min(8).max(512) }).strict())).key), true));
  api.delete('/voice/hermes/key', wrap((_c, v) => voice().clearHermesKey(v), true));
  api.get('/voice/hermes/capabilities', wrap(() => voice().hermesCapabilities()));

  // the body names the path the page prepared for (Voice talk, package G2): a GPT-Live call needs the page's WebRTC offer,
  // a talk call none (its audio goes over the call's socket); the answer's `path` says which way the call is held
  api.post('/voice/calls', wrap(async (c, v) => {
    const input = await body(c, z.object({ sdp: z.string().min(1).max(64 * 1024).optional(), resume: z.boolean().optional(), path: z.enum(VOICE_PATHS).optional() }).strict());
    return voice().start(v, { ...(input.sdp !== undefined ? { sdp: input.sdp } : {}), pageId: needPage(v), resume: input.resume, ...(input.path ? { path: input.path } : {}) });
  }, true));
  api.get('/voice/calls/:id', wrap((c, v) => voice().poll(id(c), v, c.req.query('active') === '1')));
  api.post('/voice/calls/:id/end', wrap(async (c, v) => voice().endBy(id(c), v, c.req.header('content-type')?.includes('json') ? (await body(c, z.object({ why: z.enum(['page_closed', 'connection_lost']).optional() }).strict())).why : undefined), true));
  // what the call's data channel said, from the owner page: bounded, each event handled once by its sequence
  api.post('/voice/calls/:id/events', wrap(async (c, v) => voice().events(id(c), v, (await body(c, z.object({ events: z.array(pageEvent).max(64) }).strict())).events), true));
  api.post('/voice/calls/:id/relayed', wrap(async (c, v) => voice().relayed(id(c), v, (await body(c, z.object({ ids: z.array(z.string().regex(/^r\d{1,9}$/)).max(64) }).strict())).ids), true));
  api.post('/voice/calls/:id/mute', wrap(async (c, v) => voice().setMuted(id(c), v, (await body(c, z.object({ muted: z.boolean() }).strict())).muted), true));
  api.post('/voice/calls/:id/interrupt', wrap(async (c, v) => voice().interrupt(id(c), v), true));
  api.post('/voice/calls/:id/cancel', wrap((c, v) => voice().cancelRequests(id(c), v), true));
  api.put('/voice/calls/:id/context', wrap(async (c, v) => voice().setContext(id(c), v, await body(c, uiContext)), true));
  api.post('/voice/calls/:id/ui/:command', wrap(async (c, v) => {
    const input = await body(c, z.object({ ok: z.boolean(), error: z.string().max(300).optional() }).strict());
    return voice().ack(id(c), v, z.string().regex(/^u\d{1,9}$/).parse(c.req.param('command')), input.ok, input.error);
  }, true));
  api.post('/voice/calls/:id/pending/:pending', wrap(async (c, v) => {
    const input = await body(c, z.object({ confirm: z.boolean() }).strict());
    const approval = input.confirm
      ? createSingleUseOwnerApproval(c.req.header('x-agentic-os-approval'), () => ctx.orchestration.approvalToken)
      : undefined;
    try {
      return await voice().decide(id(c), v, z.string().regex(/^p\d{1,9}$/).parse(c.req.param('pending')), input.confirm, approval);
    } finally {
      approval?.invalidate();
    }
  }, true));
  // the one-press voice setup (2026-11-23, setup.ts): the plan reads state only; the press writes the voice settings its steps
  // name (paths on this PC among them, so on the PC only) and starts nothing
  const setupQuery = (c: Context) => ({ engine: c.req.query('engine'), card: c.req.query('card'), voice: c.req.query('voice'), brain: c.req.query('brain'), folder: c.req.query('folder'), fresh: c.req.query('fresh') === '1' });
  api.get('/voice/setup', wrap((c) => voice().setup.report(setupQuery(c))));
  api.post('/voice/setup', wrap(async (c, v) => {
    if (v.door) throw coded('Set up voice writes paths on this PC, so it runs on the PC only.', 'FORBIDDEN');
    const input = await body(c, z.object({ engine: z.enum(['speechcpp', 'audiocpp', 'kokoro']).optional(), card: z.string().max(120).optional(), voice: z.string().max(300).optional(), brain: z.enum(['codex', 'claude', 'local']).optional(), folder: z.string().max(300).optional(), downloads: z.array(z.enum(['vad', 'asr', 'program', 'package', 'voice'])).max(5).optional() }).strict());
    return voice().setup.press(input);
  }, true));
  api.post('/voice/setup/cancel', wrap(() => voice().setup.cancel(), true));
  if (ctx.voice?.simulation) {
    api.post('/voice/sim/:id/say', wrap(async (c) => {
      const input = await body(c, z.object({ text: z.string().min(1).max(2000), plan: planSchema.optional() }).strict());
      voice().simulateSay(id(c), input.text, input.plan);
      return { ok: true };
    }, true));
  }
}
