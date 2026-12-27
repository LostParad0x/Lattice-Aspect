import { create } from 'zustand';
import type { VoiceCallView, VoicePageEvent, VoiceStatus, VoiceTranscriptLine, VoiceUiContext } from '@shared/voice';
import type { TalkState } from '@shared/voice-talk';
import { useApp } from '../store';
import { workspaceCommandDeps } from '../workspaces/command-deps';
import { desktop } from '../workspaces/desktop';
import { useWorkspaces } from '../workspaces/store';
import { runCommand } from './commands';
import { SimulatedPeer, WebRtcPeer, type CallPeer, type PeerEvents } from './peer';
import { TalkTransport, talkSocketTarget, type TalkEvents, type TalkTarget } from './talk';
import { PAGE_ID, voiceApi } from './voice-api';
import { useVoiceCalling } from './calling';

/**
 * The page's side of a voice call (2026-10-29; on the ChatGPT subscription since 2026-11-02, docs/voice/README.md). This
 * page owns the microphone, the speaker and the call's data channel while its call runs; the service owns the call:
 * its transcript, the requests and everything done for them. The page forwards every data-channel event to the service
 * (requests and the owner's words at once, the rest batched), sends each item the service wrote exactly once, polls (the
 * poll is also the heartbeat: a page that stops polling for 20 s has its call ended), carries out navigations and
 * acknowledges them, and reports what is selected so "this task" can be resolved.
 *
 * Barge-in (2026-11-02) is the page's: when the owner speaks over the voice for 150 ms the speaker is held silent at once
 * (reversible), and only the owner's words arriving within 700 ms confirm it, which asks the service to cut the
 * model's turn; noise alone only silences it for that moment. Interrupting speech never cancels work. Reply and barge-in latency are measured here
 * and recorded with the call. If the service cannot be reached for 15 s the peer is closed here, which ends the call.
 *
 * Voice talk (2026-11-17; qa/voice-proof/BUILD-PLAN.md package J): when the service says the next call is held on the
 * talk path (VoiceStatus.path === 'talk', read before Start; VoiceCallView.path once it has started), the page opens a
 * TalkTransport (talk.ts) instead of the peer: the microphone goes to the service as PCM frames on the call's socket and
 * its speech is played as it comes. There is no data channel, so nothing is forwarded or relayed; the socket's state,
 * transcript, delivery words, cuts and errors are kept here for the call view. Barge-in is the service's on this path
 * (its ears hear the owner and it sends a cut); the page only measures it. Polling, navigations, the screen's context,
 * mute, cancel, confirmations and the latency figures work as on GPT-Live.
 */
export type Phase = 'idle' | 'starting' | 'live' | 'ending' | 'ended';
/** Which step of `phase === 'starting'` is waiting now: `mic` while the browser prompts for microphone permission. */
export type StartStage = 'mic' | 'starting';

/** Plain words for microphone permission / device failures (never raw DOMException jargon; desktop vs browser aware, N2). */
export function micErrorWords(error: unknown, isDesktop = desktop.available): string {
  const e = error as { name?: string; message?: string } | null;
  const name = e?.name ?? '';
  const msg = e?.message ?? String(error ?? '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /permission denied|not allowed/i.test(msg)) {
    return isDesktop
      ? 'Microphone access was blocked. Allow microphone access for Lattice Aspect in Windows Privacy & security › Microphone, then try again.'
      : 'Microphone permission was denied. Allow the microphone in your browser’s address bar (or Windows privacy settings), then start the call again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || /requested device not found|no audio/i.test(msg)) {
    return 'No microphone was found on this PC. Connect a microphone and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The microphone could not be opened — another app may be using it.';
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return 'The chosen microphone is no longer available. Select Default microphone and try again.';
  }
  return msg || 'The microphone could not be opened.';
}

/** What a talk call's socket said, for the call view. */
export interface TalkView {
  state: TalkState;
  /** Transcript lines as the socket streamed them, in the order first heard; newer than the poll's copy of the same line. */
  lines: VoiceTranscriptLine[];
  /** The brain's delivery words for each reply, by transcript line id; `applied` when the speech engine used them. */
  delivery: Record<string, { text: string; applied: boolean }>;
  /** Replies the owner spoke over before they were all said, by line id. */
  cut: Record<string, true>;
  /** The one-line headphones note: shown once per call start, until dismissed or the call ends. */
  note: boolean;
}

/** The parts of a TalkTransport the store uses. */
export interface TalkCall {
  readonly micLabel: string;
  open(deviceId?: string): Promise<void>;
  connect(target: TalkTarget, callId: string): void;
  setMuted(muted: boolean): void;
  close(): void;
}

/** How the store makes each call's audio. Replaced only by the page tests, with stand-ins. */
export const voiceTransports = {
  peer: (on: PeerEvents, simulation: boolean): CallPeer => (simulation ? new SimulatedPeer(on) : new WebRtcPeer(on)),
  talk: (on: TalkEvents): TalkCall => new TalkTransport(on),
  target: (callId: string): TalkTarget => talkSocketTarget(callId, PAGE_ID),
};

const MAX_TALK_LINES = 200;

interface VoiceState {
  status?: VoiceStatus;
  statusError?: string;
  call?: VoiceCallView;
  phase: Phase;
  /** While `phase === 'starting'`: `'mic'` while waiting for browser microphone permission, `'starting'` once granted. */
  startStage?: StartStage;
  /** The microphone track on this page: muted here means nothing is captured, whatever the service has confirmed. */
  muted: boolean;
  level: number;
  /** The voice's level while it speaks (display only). */
  out: number;
  micLabel: string;
  devices: Array<{ id: string; label: string }>;
  deviceId: string;
  error?: string;
  /** The call popover in the top bar. */
  open: boolean;
  /** Voice talk: what the call's socket said (undefined for a GPT-Live call). */
  talk?: TalkView;
  dismissTalkNote(): void;
  setOpen(open: boolean): void;
  refresh(): Promise<void>;
  loadDevices(): Promise<void>;
  selectDevice(id: string): void;
  start(resume?: boolean): Promise<void>;
  /** `why` only when the page ends a call it did not mean to: its tab closing, its connection dropping. */
  end(why?: 'page_closed' | 'connection_lost'): Promise<void>;
  /** Unload a warm speech server Lattice Aspect started itself (2026-11-27). */
  unloadSpeech(): Promise<void>;
  toggleMute(): Promise<void>;
  cancelRequests(): Promise<void>;
  decide(pendingId: string, confirm: boolean): Promise<void>;
}

const MIC_KEY = 'aos.voice.mic';
const readMic = () => { try { return localStorage.getItem(MIC_KEY) ?? ''; } catch { return ''; } };

let peer: CallPeer | undefined;
/** Voice talk: the call's socket and audio, in the peer's place. */
let talk: TalkCall | undefined;
/** The last error the talk socket reported that did not end the call: cleared once the voice is heard again. */
let talkError = '';
/** This page drives a call (its microphone and speaker are open), on either path. */
const driving = () => !!(peer || talk);
let pollTimer: number | undefined;
let lastOk = 0;
let lastInteraction = 0;
/** The page is going away, so a peer closing now is the tab closing, not a lost connection. */
let leaving = false;
const done = new Set<string>();
const relayDone = new Set<string>();
let contextSent = '';
let t0 = 0;
let eventSeq = 0;
let eventBuf: VoicePageEvent[] = [];
let flushTimer: number | undefined;
let flushing: Promise<void> | undefined;
/** Barge-in: when the owner's speech over the voice began, when the speaker was silenced, the confirmation timer. */
let bargeSince = 0;
let bargeAt = 0;
let bargeTimer: number | undefined;
let outLevel = 0;
/** Reply latency: the owner's last speech, and whether we wait for the voice's first sound after it. */
let speakingSince = 0;
let quietSince = 0;
let replyFrom = 0;
const BARGE_MIC = 0.12;
const VOICE_OUT = 0.08;
let contextTimer: number | undefined;
let unsubscribe: Array<() => void> = [];
/** Incremented on each start/cancel so a cancelled mic-permission prompt never resumes a stale start. */
let startSeq = 0;

/** What this page shows, for "this team" and "this task": references only, resolved and checked by the service. */
export function uiContext(): VoiceUiContext {
  const ws = useWorkspaces.getState();
  const active = ws.active();
  const teamId = active?.teamId;
  const focus = teamId ? ws.teamFocus[teamId] : undefined;
  const convo = active ? ws.convoFocus[active.id] : undefined;
  const project = useApp.getState().selectedProjectId;
  return {
    ...(active ? { workspace: { id: active.id, name: active.name, ...(active.projectId ? { projectId: active.projectId } : {}), ...(teamId ? { teamId } : {}) } } : {}),
    ...(project ? { selectedProjectId: project } : {}),
    ...(teamId ? { focusedTeamId: teamId } : {}),
    ...(focus?.taskId ? { focusedTaskId: focus.taskId } : {}),
    ...(convo ? { focusedConversation: { managedId: convo } } : {}),
    openPanels: Object.keys(ws.openTypes).slice(0, 40),
  };
}

export const useVoice = create<VoiceState>((set, get) => {
  const fail = (e: unknown) => set({ error: (e as Error).message || String(e) });

  const stopLocal = () => {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
    window.clearTimeout(contextTimer);
    for (const u of unsubscribe) u();
    unsubscribe = [];
    peer?.close();
    peer = undefined;
    talk?.close();
    talk = undefined;
    talkError = '';
    done.clear();
    relayDone.clear();
    window.clearTimeout(flushTimer);
    window.clearTimeout(bargeTimer);
    eventBuf = [];
    bargeSince = bargeAt = speakingSince = quietSince = replyFrom = 0;
    contextSent = '';
    const view = get().talk;
    set({ level: 0, out: 0, muted: false, ...(view ? { talk: { ...view, state: 'closed' as const, note: false } } : {}) });
  };

  const patchTalk = (fn: (t: TalkView) => Partial<TalkView>) => { const t = get().talk; if (t) set({ talk: { ...t, ...fn(t) } }); };

  const syncContext = (id: string) => {
    window.clearTimeout(contextTimer);
    contextTimer = window.setTimeout(() => {
      const ctx = uiContext(), text = JSON.stringify(ctx);
      if (text === contextSent) return;
      contextSent = text;
      void voiceApi.context(id, ctx).catch(() => { contextSent = ''; });
    }, 500);
  };

  /** Hand buffered data-channel events to the service; the owner's words and requests go at once. */
  const flush = () => {
    window.clearTimeout(flushTimer);
    flushTimer = undefined;
    const id = get().call?.id;
    if (!id || !eventBuf.length) return;
    const batch = eventBuf.splice(0, 64);
    flushing = (flushing ?? Promise.resolve()).then(() => voiceApi.events(id, batch).then((c) => apply(c)).catch(() => undefined));
    if (eventBuf.length) flushTimer = window.setTimeout(flush, 0);
  };

  const forward = (type: string, body: Record<string, unknown>) => {
    eventSeq += 1;
    eventBuf.push({ seq: eventSeq, t: Math.round(performance.now() - t0), type, body });
    if (type === 'delegation.created' || type === 'input_transcript.added' || type === 'aos.latency') flush();
    else if (!flushTimer) flushTimer = window.setTimeout(flush, 80);
  };

  const onChannelEvent = (event: Record<string, unknown> & { type: string }) => {
    if (event.type === 'input_transcript.added' && bargeAt) confirmBarge();
    forward(event.type, event);
  };

  /** The owner's words (or more speech) confirmed the barge-in: cut the model's turn, then let the speaker play again. */
  const confirmBarge = () => {
    if (!bargeAt) return;
    window.clearTimeout(bargeTimer);
    const id = get().call?.id;
    bargeAt = 0;
    if (id) void voiceApi.interrupt(id).catch(() => undefined).finally(() => window.setTimeout(() => peer?.silence(false), 250));
    else peer?.silence(false);
  };

  /** Microphone level, about every 80 ms: barge-in over the voice, and where the owner's speech ends (reply latency). */
  const onLevel = (level: number) => {
    set({ level });
    const now = performance.now();
    const speaking = level > BARGE_MIC && !get().muted;
    if (speaking) { if (!speakingSince) speakingSince = now; quietSince = 0; }
    else if (speakingSince) {
      if (!quietSince) quietSince = now;
      if (now - quietSince > 600) { if (now - speakingSince > 300) replyFrom = quietSince; speakingSince = 0; quietSince = 0; }
    }
    if (speaking && outLevel > VOICE_OUT) {
      if (!bargeSince) bargeSince = now;
      // on the talk path the service hears the owner and cuts the voice itself; the page only measures it (talkHandlers)
      else if (!talk && !bargeAt && now - bargeSince >= 150) {
        bargeAt = now;
        peer?.silence(true);
        forward('aos.latency', { kind: 'barge', ms: Math.round(now - bargeSince) });
        bargeTimer = window.setTimeout(() => { if (bargeAt) { bargeAt = 0; peer?.silence(false); } }, 700);
      }
    } else if (!speaking) bargeSince = 0;
  };

  /** The voice's level: its first sound after the owner stopped is the reply latency. */
  const onOutput = (out: number) => {
    outLevel = out;
    set({ out });
    if (replyFrom && out > VOICE_OUT) {
      forward('aos.latency', { kind: 'reply', ms: Math.round(performance.now() - replyFrom) });
      replyFrom = 0;
    }
  };

  const apply = async (call: VoiceCallView) => {
    set({ call });
    if (call.state === 'closed' || call.state === 'failed') {
      stopLocal();
      set({ phase: 'ended', startStage: undefined, ...(!get().error && call.error ? { error: call.error } : {}) });
      void get().refresh();
      return;
    }
    if (call.state === 'live' && get().phase === 'starting') set({ phase: 'live', startStage: undefined });
    if (!call.mine) return;
    const sent: string[] = [];
    for (const item of call.relay) {
      if (relayDone.has(item.id)) continue;
      if (!peer?.send(item.event as unknown as Record<string, unknown>)) break;
      relayDone.add(item.id);
      sent.push(item.id);
    }
    if (sent.length) void voiceApi.relayed(call.id, sent).catch(() => undefined);
    for (const cmd of call.ui) {
      if (done.has(cmd.id)) continue;
      done.add(cmd.id);
      const result = await runCommand(cmd, workspaceCommandDeps);
      void voiceApi.ack(call.id, cmd.id, result.ok, result.error).catch(() => undefined);
    }
  };

  /** What the talk socket says, kept for the call view; its closing unasked ends the call as the peer's does. */
  const talkHandlers = (): TalkEvents => ({
    level: onLevel,
    output: onOutput,
    state: (state) => patchTalk(() => ({ state })),
    transcript: (line, _final, cut) => patchTalk((t) => {
      const at = t.lines.findIndex((l) => l.id === line.id);
      const lines = at < 0 ? [...t.lines, line].slice(-MAX_TALK_LINES) : t.lines.map((l, i) => (i === at ? line : l));
      return { lines, ...(cut && !t.cut[line.id] ? { cut: { ...t.cut, [line.id]: true as const } } : {}) };
    }),
    delivery: (lineId, text, applied) => patchTalk((t) => ({ delivery: { ...t.delivery, [lineId]: { text, applied } } })),
    cut: (_fromSeq, reason) => {
      // barge-in latency on this path: from the owner speaking over the voice to the service's cut arriving
      if (reason === 'barge-in' && bargeSince) { forward('aos.latency', { kind: 'barge', ms: Math.round(performance.now() - bargeSince) }); bargeSince = 0; }
    },
    error: (_code, message, fatal) => { if (!fatal) talkError = message; set({ error: message }); },
    sounding: () => { if (talkError && get().error === talkError) set({ error: undefined }); talkError = ''; },
    failed: (why) => set({ error: why }),
    closed: (why) => {
      if (get().phase !== 'live' && get().phase !== 'starting') return;
      if (!leaving) set({ error: why });
      void get().end(leaving ? 'page_closed' : 'connection_lost');
    },
  });

  /** A talk call: the microphone and the audio worklets first, then the call on the service, then its socket. */
  const startTalk = async (resume: boolean, seq: number) => {
    const t = voiceTransports.talk(talkHandlers());
    talk = t;
    let micStage = true;
    try {
      await t.open(get().deviceId || undefined);
      micStage = false;
      if (talk !== t || startSeq !== seq) { t.close(); return; }
      set({ micLabel: t.micLabel, startStage: 'starting' });
      void get().loadDevices();
      const started = await voiceApi.start(null, resume);
      if (talk !== t || startSeq !== seq) { void voiceApi.end(started.call.id).catch(() => undefined); t.close(); return; }
      set({ call: started.call });
      if (started.call.path !== 'talk') return void mismatch(started.call);
      t.connect(voiceTransports.target(started.call.id), started.call.id);
      lastOk = Date.now();
      lastInteraction = Date.now();
      unsubscribe = [useWorkspaces.subscribe(() => syncContext(started.call.id)), useApp.subscribe(() => syncContext(started.call.id))];
      syncContext(started.call.id);
      void poll();
    } catch (e) {
      if (talk !== t || startSeq !== seq) { t.close(); return; }
      stopLocal();
      set({ phase: 'idle', startStage: undefined, error: micStage ? micErrorWords(e) : ((e as Error).message || String(e)) });
      void get().refresh();
    }
  };

  /** The service held the call on the other path than this page prepared for (the setting or the module changed meanwhile). */
  const mismatch = async (call: VoiceCallView) => {
    set({ call });
    await get().end();
    set({ error: 'The voice settings changed while the call was starting. Start it again.' });
  };

  const poll = async () => {
    const id = get().call?.id;
    if (!id || !driving()) return;
    try {
      await apply(await voiceApi.poll(id, Date.now() - lastInteraction < 5000));
      lastOk = Date.now();
    } catch (e) {
      // the service is gone or refuses: after 15 s the peer closes here, which ends the session at OpenAI too
      if (Date.now() - lastOk > 15_000) {
        stopLocal();
        set({ phase: 'ended', error: `Lost contact with Lattice Aspect (${(e as Error).message}). The call was closed on this page.` });
        return;
      }
    }
    if (driving()) pollTimer = window.setTimeout(() => void poll(), get().phase === 'live' ? 400 : 700);
  };

  return {
    phase: 'idle',
    muted: false,
    level: 0,
    out: 0,
    micLabel: '',
    devices: [],
    deviceId: readMic(),
    open: false,
    setOpen: (open) => set({ open }),
    dismissTalkNote: () => patchTalk(() => ({ note: false })),

    async refresh() {
      try {
        const status = await voiceApi.status();
        set({ status, statusError: undefined });
        // a call this page is not driving (another window, or one that ended) is shown from the status
        if (!driving()) set({ call: status.call ?? undefined, phase: status.call && (status.call.state === 'live' || status.call.state === 'starting') ? (status.call.mine ? 'live' : 'idle') : get().phase === 'ended' ? 'ended' : 'idle' });
      } catch (e) {
        set({ statusError: (e as Error).message });
      }
    },

    async loadDevices() {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        set({ devices: all.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default').map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` })) });
      } catch {
        set({ devices: [] });
      }
    },

    selectDevice(id) {
      try { localStorage.setItem(MIC_KEY, id); } catch { /* the choice lasts for this page */ }
      set({ deviceId: id });
    },

    async start(resume = false) {
      if (driving() || get().phase === 'starting') return;
      const status = get().status;
      const onTalk = status?.path === 'talk';
      const seq = ++startSeq;
      set({ phase: 'starting', startStage: 'mic', error: undefined, call: undefined, talk: onTalk ? { state: 'connecting', lines: [], delivery: {}, cut: {}, note: true } : undefined });
      t0 = performance.now();
      eventSeq = 0;
      if (onTalk) return startTalk(resume, seq);
      const handlers = {
        level: onLevel,
        output: onOutput,
        event: onChannelEvent,
        failed: (why: string) => set({ error: why }),
        closed: () => { if (get().phase === 'live' || get().phase === 'starting') void get().end(leaving ? 'page_closed' : 'connection_lost'); },
      };
      const p = voiceTransports.peer(handlers, !!status?.simulation);
      peer = p;
      let micStage = true;
      try {
        const offer = await p.offer(get().deviceId || undefined);
        micStage = false;
        if (peer !== p || startSeq !== seq) { p.close(); return; }
        set({ micLabel: p.micLabel, startStage: 'starting' });
        void get().loadDevices();
        const started = await voiceApi.start(offer, resume);
        if (peer !== p || startSeq !== seq) { void voiceApi.end(started.call.id).catch(() => undefined); p.close(); return; }
        if (started.call.path === 'talk') return void mismatch(started.call);
        await p.answer(started.answer);
        set({ call: started.call });
        lastOk = Date.now();
        lastInteraction = Date.now();
        unsubscribe = [useWorkspaces.subscribe(() => syncContext(started.call.id)), useApp.subscribe(() => syncContext(started.call.id))];
        syncContext(started.call.id);
        void poll();
      } catch (e) {
        if (peer !== p || startSeq !== seq) { p.close(); return; }
        stopLocal();
        set({ phase: 'idle', startStage: undefined, error: micStage ? micErrorWords(e) : ((e as Error).message || String(e)) });
        void get().refresh();
      }
    },

    async end(why) {
      startSeq += 1;
      const call = get().call;
      if (!call) { stopLocal(); set({ phase: 'idle', startStage: undefined }); return; }
      set({ phase: 'ending', startStage: undefined });
      try {
        // the service closes the billable session first (session.close, then the hangup fallback) and records its usage
        set({ call: await voiceApi.end(call.id, why) });
      } catch (e) {
        fail(e);
      } finally {
        stopLocal();
        set({ phase: 'ended', startStage: undefined });
        void get().refresh();
      }
    },

    async unloadSpeech() {
      try {
        const status = await voiceApi.unloadSpeech();
        set({ status, error: undefined });
      } catch (e) {
        fail(e);
      }
    },

    async toggleMute() {
      const call = get().call;
      const muted = !get().muted;
      // the track stops at once, before the service is told: muting never waits on the network
      peer?.setMuted(muted);
      talk?.setMuted(muted);
      set({ muted });
      if (call) await voiceApi.mute(call.id, muted).then((c) => set({ call: c })).catch(fail);
    },

    async cancelRequests() {
      const call = get().call;
      if (call) await voiceApi.cancel(call.id).then((c) => set({ call: c })).catch(fail);
    },

    async decide(pendingId, confirm) {
      const call = get().call;
      if (call) await voiceApi.decide(call.id, pendingId, confirm).then((c) => set({ call: c })).catch(fail);
    },
  };
});

// the navigation's Voice place reads this one flag (voice/calling.ts), so the frame does not load this store by itself
useVoice.subscribe((s) => { const calling = s.phase === 'live' || s.phase === 'starting'; if (useVoiceCalling.getState().calling !== calling) useVoiceCalling.setState({ calling }); });

/** Any use of the page counts as activity, so a quiet call that is being read is not ended as idle. */
if (typeof window !== 'undefined') {
  const touch = () => { lastInteraction = Date.now(); };
  window.addEventListener('pointerdown', touch, { passive: true });
  window.addEventListener('keydown', touch, { passive: true });
  // leaving the page ends its peer, and so the session (the service records it when the sideband reports the close)
  window.addEventListener('pagehide', () => { leaving = true; peer?.close(); talk?.close(); });
}
