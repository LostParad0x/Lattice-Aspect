import { approvalToken, request } from '../api';
import type { VoiceCallView, VoiceHermesCapabilities, VoicePageEvent, VoiceSettings, VoiceStartResult, VoiceStatus, VoiceTalkSettings, VoiceUiContext } from '@shared/voice';
import type { TalkCheck, TalkEndpointsView, TalkModelsView, TalkVoicesView, VoiceTalkView } from '@shared/voice-talk-settings';
import type { SetupDownloadId, VoiceSetupReport } from '@shared/voice-setup';

/** A change to Voice talk's settings: any part of the path and of each group (the service merges it part by part). */
export type VoiceTalkPatch = {
  path?: VoiceSettings['path'];
  brain?: Partial<VoiceTalkSettings['brain']>;
  speech?: { engine?: VoiceTalkSettings['speech']['engine']; speechcpp?: Partial<VoiceTalkSettings['speech']['speechcpp']>; audiocpp?: Partial<VoiceTalkSettings['speech']['audiocpp']>; kokoro?: Partial<VoiceTalkSettings['speech']['kokoro']>; openaiCompatible?: Partial<VoiceTalkSettings['speech']['openaiCompatible']> };
  ears?: Partial<VoiceTalkSettings['ears']>;
  keepWarmMinutes?: number;
};

/**
 * Voice (2026-10-29; docs/voice/README.md). Changes carry the per-boot approval token like every other change, and every
 * request carries this page's voice identity: the service lets only the page that started a call drive it. The page
 * never sees a key or token (there is none: the Codex CLI's own sign-in carries the call); it gets the SDP answer for its
 * own offer, forwards what the call's data channel says, and sends only what the service wrote.
 */
let token: string | undefined;

/** One per page load (tab, window or popout); never stored. */
export const PAGE_ID = (() => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
})();

const headers = () => ({ 'x-agentic-os-voice-page': PAGE_ID });

async function change<T>(method: string, url: string, data: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  // a failed change is never replayed; a new token only applies to the next deliberate action
  try { return await request<T>(method, url, data, { ...headers(), 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}

const call = (id: string) => `/api/voice/calls/${encodeURIComponent(id)}`;

/** The owner's choices for the voice setup's plan: the other speech program, the graphics card, the voice, the brain, where downloads go; fresh looks again. */
export interface SetupQuery { engine?: 'speechcpp' | 'audiocpp' | 'kokoro'; card?: string; voice?: string; brain?: 'codex' | 'claude' | 'local'; folder?: string; fresh?: boolean }
const setupQuery = (q: SetupQuery) => {
  const p = new URLSearchParams();
  if (q.engine) p.set('engine', q.engine);
  if (q.card) p.set('card', q.card);
  if (q.voice) p.set('voice', q.voice);
  if (q.brain) p.set('brain', q.brain);
  if (q.folder) p.set('folder', q.folder);
  if (q.fresh) p.set('fresh', '1');
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const voiceApi = {
  status: () => request<VoiceStatus>('GET', '/api/voice/status', undefined, headers()),
  settings: (patch: Partial<Omit<VoiceSettings, 'limits' | 'hermes'>> & { limits?: Partial<VoiceSettings['limits']>; hermes?: Partial<VoiceSettings['hermes']> }) => change<VoiceStatus>('PATCH', '/api/voice/settings', patch),
  hermesKey: (key: string) => change<VoiceStatus>('PUT', '/api/voice/hermes/key', { key }),
  clearHermesKey: () => change<VoiceStatus>('DELETE', '/api/voice/hermes/key'),
  hermesCapabilities: () => request<VoiceHermesCapabilities>('GET', '/api/voice/hermes/capabilities', undefined, headers()),
  /**
   * A GPT-Live call sends its SDP offer; a voice talk call sends none (its audio goes on its own socket, talk.ts). `path`
   * is the way this page prepared for: the service refuses (CONFLICT) instead of holding the call the other way.
   */
  start: (sdp: string | null, resume = false) => change<VoiceStartResult>('POST', '/api/voice/calls', { ...(sdp !== null ? { sdp } : {}), ...(resume ? { resume } : {}), path: sdp !== null ? 'live' : 'talk' }),
  poll: (id: string, active: boolean) => request<VoiceCallView>('GET', `${call(id)}${active ? '?active=1' : ''}`, undefined, headers()),
  end: (id: string, why?: 'page_closed' | 'connection_lost') => change<VoiceCallView>('POST', `${call(id)}/end`, why ? { why } : {}),
  events: (id: string, events: VoicePageEvent[]) => change<VoiceCallView>('POST', `${call(id)}/events`, { events }),
  relayed: (id: string, ids: string[]) => change<VoiceCallView>('POST', `${call(id)}/relayed`, { ids }),
  mute: (id: string, muted: boolean) => change<VoiceCallView>('POST', `${call(id)}/mute`, { muted }),
  interrupt: (id: string) => change<VoiceCallView>('POST', `${call(id)}/interrupt`),
  cancel: (id: string) => change<VoiceCallView>('POST', `${call(id)}/cancel`),
  context: (id: string, ui: VoiceUiContext) => change<VoiceCallView>('PUT', `${call(id)}/context`, ui),
  ack: (id: string, command: string, ok: boolean, error?: string) => change<VoiceCallView>('POST', `${call(id)}/ui/${encodeURIComponent(command)}`, { ok, ...(error ? { error: error.slice(0, 300) } : {}) }),
  decide: (id: string, pending: string, confirm: boolean) => change<VoiceCallView>('POST', `${call(id)}/pending/${encodeURIComponent(pending)}`, { confirm }),
  // Voice talk (the voice-talk module, 2026-11-17): its settings, the check of each part and the engine's voices
  talkSettings: () => request<VoiceTalkView>('GET', '/api/voice/talk/settings', undefined, headers()),
  saveTalk: (patch: VoiceTalkPatch) => change<VoiceTalkView>('PATCH', '/api/voice/talk/settings', patch),
  talkCheck: () => request<TalkCheck>('GET', '/api/voice/talk/check', undefined, headers()),
  talkVoices: () => request<TalkVoicesView>('GET', '/api/voice/talk/voices', undefined, headers()),
  /** Read-only local WAV preview URL for a voice on this PC (plays in the browser without starting any speech server). */
  voiceSampleUrl: (filePath: string) => `/api/voice/talk/voice-sample?path=${encodeURIComponent(filePath)}`,
  /** Local CPU WAV sample URL for a Kokoro-82M speaker once downloaded (starts no GPU process or speech server). */
  kokoroSampleUrl: (speaker: string) => `/api/voice/talk/kokoro-sample?speaker=${encodeURIComponent(speaker)}`,
  talkModels: (runtime: VoiceTalkSettings['brain']['runtime']) => request<TalkModelsView>('GET', `/api/voice/talk/models?runtime=${encodeURIComponent(runtime)}`, undefined, headers()),
  /** The local brain's servers (2026-11-23): Local models' list, each read on this PC. */
  talkEndpoints: () => request<TalkEndpointsView>('GET', '/api/voice/talk/endpoints', undefined, headers()),
  /** Unload a warm speech server Lattice Aspect started itself (2026-11-27). */
  unloadSpeech: () => change<VoiceStatus>('POST', '/api/voice/talk/speech/unload'),
  /** The one-press voice setup (2026-11-23): the plan for this PC and the owner's choice (reads state only), and the press. */
  setup: (q: SetupQuery = {}) => request<VoiceSetupReport>('GET', `/api/voice/setup${setupQuery(q)}`, undefined, headers()),
  pressSetup: (q: SetupQuery & { downloads?: SetupDownloadId[] }) => change<VoiceSetupReport>('POST', '/api/voice/setup', q),
  cancelSetup: () => change<VoiceSetupReport>('POST', '/api/voice/setup/cancel'),
  simSay: (id: string, text: string, plan?: { calls: Array<{ name: string; args: Record<string, unknown> }>; text?: string }) => change<{ ok: true }>('POST', `/api/voice/sim/${encodeURIComponent(id)}/say`, { text, ...(plan ? { plan } : {}) }),
};
