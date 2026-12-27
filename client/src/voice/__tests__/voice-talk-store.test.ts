import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceCallView, VoiceStatus } from '@shared/voice';
import { DEFAULT_VOICE_SETTINGS } from '@shared/voice';
import type { PeerEvents } from '../peer';
import type { TalkEvents, TalkTarget } from '../talk';

/**
 * Voice talk in the page's store and call view (2026-11-17; package J): the store picks the talk transport or the WebRTC
 * peer by the path the service names, and the GPT-Live path keeps its behaviour. The service's routes, the transports and
 * the workspace stores are stand-ins; nothing opens a microphone, a socket or an audio device.
 */
const api = vi.hoisted(() => {
  // node has timers but no window; the store needs its timers and adds two page listeners
  (globalThis as { window?: unknown }).window = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis), addEventListener: () => undefined };
  return { log: [] as string[], start: undefined as unknown, poll: undefined as unknown };
});

vi.mock('../voice-api', () => {
  const rec = (name: string, result: () => unknown) => async (...args: unknown[]) => { api.log.push(`${name} ${JSON.stringify(args)}`); return result(); };
  return {
    PAGE_ID: 'a1b2c3d4e5f60718293a4b5c',
    voiceApi: {
      status: rec('status', () => { throw new Error('no status in this test'); }),
      start: rec('start', () => api.start),
      poll: rec('poll', () => api.poll),
      end: rec('end', () => ({ ...(api.poll as object), state: 'closed', closeReason: 'ended' })),
      events: rec('events', () => api.poll),
      relayed: rec('relayed', () => api.poll),
      mute: rec('mute', () => api.poll),
      cancel: rec('cancel', () => api.poll),
      decide: rec('decide', () => api.poll),
      context: rec('context', () => api.poll),
      ack: rec('ack', () => api.poll),
      interrupt: rec('interrupt', () => api.poll),
      unloadSpeech: rec('unloadSpeech', () => api.poll),
    },
  };
});
vi.mock('../../store', () => ({ useApp: { getState: () => ({ selectedProjectId: undefined }), subscribe: () => () => undefined } }));
vi.mock('../../workspaces/dock', () => ({ dock: {} }));
vi.mock('../../workspaces/store', () => ({ useWorkspaces: { getState: () => ({ active: () => undefined, workspaces: [], teamFocus: {}, convoFocus: {}, openTypes: {} }), subscribe: () => () => undefined } }));

const { useVoice, voiceTransports, micErrorWords } = await import('../store');
const { VoiceCallBody, Transcript, mergeTalkLines, talkCaption, transcriptText, copyTranscript, MIC_WAIT_CAPTION, MIC_WAIT_FEED, connectingCaption } = await import('../VoiceCall');
const { VoiceDock } = await import('../VoiceDock');

const CALL = 'vc_0123456789abcdef';
function callView(o: Partial<VoiceCallView> = {}): VoiceCallView {
  return { id: CALL, state: 'live', mine: true, owner: 'this PC', startedAt: '2026-11-17T10:00:00.000Z', liveAt: '2026-11-17T10:00:01.000Z', muted: false, seconds: 12, endsBy: '2026-11-17T10:30:00.000Z', transcript: [], pending: [], activity: [], ui: [], relay: [], latency: { reply: [], barge: [], tier0: [] }, seq: 1, ...o };
}
function status(o: Partial<VoiceStatus> = {}): VoiceStatus {
  return { settings: { ...DEFAULT_VOICE_SETTINGS, enabled: true }, worker: { ready: true, missing: [] }, usage: { day: '2026-11-17', today: { seconds: 60, calls: 1 }, remainingDailySeconds: 7000 }, blockers: [], call: null, viaDoor: false, killSwitch: false, simulation: false, path: 'live', hermes: { keyState: 'none', url: '', profile: '' }, ...o };
}

/** Stand-in transports: what the store asked of each, and the handlers it gave them. */
let made: string[] = [];
let talkOn: TalkEvents = {};
let peerOn: PeerEvents = {};
const real = { ...voiceTransports };
beforeEach(() => {
  made = [];
  api.log = [];
  voiceTransports.talk = (on) => {
    talkOn = on;
    made.push('talk');
    return {
      micLabel: 'Desk mic',
      open: async (device) => { made.push(`talk open ${device ?? ''}`); },
      connect: (target: TalkTarget, id: string) => { made.push(`talk connect ${target.url} ${target.protocols.join(',')} ${id}`); },
      setMuted: (m) => { made.push(`talk muted ${m}`); },
      close: () => { made.push('talk closed'); },
    };
  };
  voiceTransports.target = (id) => ({ url: `ws://127.0.0.1:4871/api/voice/calls/${id}/talk`, protocols: ['aos-voice-talk.1', 'aos-voice-page.a1b2c3d4e5f60718293a4b5c'] });
  voiceTransports.peer = (on, simulation) => {
    peerOn = on;
    made.push(`peer ${simulation ? 'simulated' : 'webrtc'}`);
    return {
      micLabel: 'Desk mic',
      offer: async () => { made.push('peer offer'); return 'v=0 offer'; },
      answer: async (sdp) => { made.push(`peer answer ${sdp}`); },
      setMuted: (m) => { made.push(`peer muted ${m}`); },
      duck: () => undefined,
      silence: (on2) => { made.push(`peer silence ${on2}`); },
      send: (e) => { made.push(`peer send ${JSON.stringify(e)}`); return true; },
      close: () => { made.push('peer closed'); },
    };
  };
});
afterEach(async () => {
  if (useVoice.getState().phase === 'live' || useVoice.getState().phase === 'starting') await useVoice.getState().end();
  useVoice.setState({ phase: 'idle', call: undefined, talk: undefined, error: undefined });
  Object.assign(voiceTransports, real);
});
const flush = () => new Promise((r) => setTimeout(r, 0));
const calls = (name: string) => api.log.filter((l) => l.startsWith(`${name} `));

describe('the store on the talk path', () => {
  it('opens the talk transport, starts the call with no offer, then connects its socket', async () => {
    useVoice.setState({ status: status({ path: 'talk' }), deviceId: 'mic-2' });
    api.start = { call: callView({ path: 'talk', state: 'starting' }), answer: '' };
    api.poll = callView({ path: 'talk' });
    await useVoice.getState().start();
    await flush();
    expect(made).toEqual(['talk', 'talk open mic-2', `talk connect ws://127.0.0.1:4871/api/voice/calls/${CALL}/talk aos-voice-talk.1,aos-voice-page.a1b2c3d4e5f60718293a4b5c ${CALL}`]);
    expect(calls('start')).toEqual(['start [null,false]']);
    expect(useVoice.getState().phase).toBe('live');
    expect(useVoice.getState().talk).toMatchObject({ state: 'connecting', note: true });
  });

  it('keeps what the socket says for the view, and forwards no data-channel events', async () => {
    useVoice.setState({ status: status({ path: 'talk' }) });
    api.start = { call: callView({ path: 'talk' }), answer: '' };
    api.poll = callView({ path: 'talk', relay: [{ id: 'r1', event: { type: 'input_audio.pause' } }] });
    await useVoice.getState().start();
    await flush();
    talkOn.state?.('thinking', false);
    talkOn.transcript?.({ id: 't1', speaker: 'you', text: 'How is the build team doing', startMs: 0, endMs: 900 }, true, false);
    talkOn.transcript?.({ id: 't2', speaker: 'assistant', text: 'Two of', startMs: 1200, endMs: 1300 }, false, false);
    talkOn.transcript?.({ id: 't2', speaker: 'assistant', text: 'Two of three tasks are done', startMs: 1200, endMs: 2100 }, true, true);
    talkOn.delivery?.('t2', 'calm, brief', true);
    const t = useVoice.getState().talk!;
    expect(t.state).toBe('thinking');
    expect(t.lines.map((l) => [l.id, l.text])).toEqual([['t1', 'How is the build team doing'], ['t2', 'Two of three tasks are done']]);
    expect(t.cut).toEqual({ t2: true });
    expect(t.delivery).toEqual({ t2: { text: 'calm, brief', applied: true } });
    // nothing goes to a data channel on this path: no relay, no forwarded events
    expect(made.filter((m) => m.startsWith('peer'))).toEqual([]);
    expect(calls('relayed')).toEqual([]);
    expect(calls('events')).toEqual([]);
  });

  it('shows a reported error, clears one that did not end the call once the voice is heard again', async () => {
    useVoice.setState({ status: status({ path: 'talk' }) });
    api.start = { call: callView({ path: 'talk' }), answer: '' };
    api.poll = callView({ path: 'talk' });
    await useVoice.getState().start();
    talkOn.error?.('speech', 'The speech server is not answering.', false);
    expect(useVoice.getState().error).toBe('The speech server is not answering.');
    talkOn.sounding?.();
    expect(useVoice.getState().error).toBeUndefined();
    talkOn.error?.('ears', 'The speech models are missing. Name their folders in Settings, Voice.', true);
    talkOn.sounding?.();
    expect(useVoice.getState().error).toMatch(/models are missing/);
  });

  it('mutes the transport at once, and mute, Confirm, Decline and Cancel go to the service as on GPT-Live', async () => {
    useVoice.setState({ status: status({ path: 'talk' }) });
    api.start = { call: callView({ path: 'talk' }), answer: '' };
    api.poll = callView({ path: 'talk' });
    await useVoice.getState().start();
    await useVoice.getState().toggleMute();
    expect(made).toContain('talk muted true');
    expect(useVoice.getState().muted).toBe(true);
    await useVoice.getState().decide('p1', true);
    await useVoice.getState().decide('p2', false);
    await useVoice.getState().cancelRequests();
    expect(calls('mute')).toEqual([`mute ["${CALL}",true]`]);
    expect(calls('decide')).toEqual([`decide ["${CALL}","p1",true]`, `decide ["${CALL}","p2",false]`]);
    expect(calls('cancel')).toEqual([`cancel ["${CALL}"]`]);
  });

  it('measures barge-in from the owner speaking over the voice to the service\'s cut, and records it as GPT-Live\'s is', async () => {
    useVoice.setState({ status: status({ path: 'talk' }) });
    api.start = { call: callView({ path: 'talk' }), answer: '' };
    api.poll = callView({ path: 'talk' });
    await useVoice.getState().start();
    talkOn.output?.(0.5);
    talkOn.level?.(0.5);
    await new Promise((r) => setTimeout(r, 30));
    talkOn.level?.(0.5);
    talkOn.cut?.(7, 'barge-in');
    await flush();
    const sent = calls('events');
    expect(sent).toHaveLength(1);
    const [, events] = JSON.parse(sent[0]!.slice('events '.length)) as [string, Array<{ type: string; body: { kind: string; ms: number } }>];
    expect(events.map((e) => [e.type, e.body.kind])).toEqual([['aos.latency', 'barge']]);
    expect(events[0]!.body.ms).toBeGreaterThanOrEqual(20);
    // the page does not silence the voice or interrupt on its own here: the service's ears decide
    expect(calls('interrupt')).toEqual([]);
  });

  it('ends the call and closes the transport; a socket closing unasked ends it as a lost connection', async () => {
    useVoice.setState({ status: status({ path: 'talk' }) });
    api.start = { call: callView({ path: 'talk' }), answer: '' };
    api.poll = callView({ path: 'talk' });
    await useVoice.getState().start();
    await useVoice.getState().end();
    expect(calls('end')).toEqual([`end ["${CALL}",null]`]);
    expect(made.at(-1)).toBe('talk closed');
    expect(useVoice.getState()).toMatchObject({ phase: 'ended', talk: { state: 'closed', note: false } });
    await useVoice.getState().start();
    await flush();
    talkOn.closed?.('The voice socket closed (1006).');
    await flush();
    expect(calls('end').at(-1)).toBe(`end ["${CALL}","connection_lost"]`);
  });

  it('ends a call the service held on GPT-Live after this page prepared for talk', async () => {
    useVoice.setState({ status: status({ path: 'talk' }) });
    api.start = { call: callView(), answer: 'v=0 answer' };
    api.poll = callView();
    await useVoice.getState().start();
    await flush();
    expect(calls('end')).toHaveLength(1);
    expect(made.some((m) => m.startsWith('talk connect'))).toBe(false);
    expect(made).toContain('talk closed');
    expect(useVoice.getState().error).toMatch(/settings changed/);
  });
});

describe('the store on the GPT-Live path is unchanged', () => {
  it('offers, answers, forwards data-channel events and sends relay items, with no talk transport', async () => {
    useVoice.setState({ status: status({ simulation: true }) });
    api.start = { call: callView({ state: 'starting' }), answer: 'v=0 answer' };
    api.poll = callView({ relay: [{ id: 'r1', event: { type: 'input_audio.pause' } }] });
    await useVoice.getState().start();
    await flush();
    expect(made.slice(0, 3)).toEqual(['peer simulated', 'peer offer', 'peer answer v=0 answer']);
    expect(made).toContain('peer send {"type":"input_audio.pause"}');
    expect(calls('start')).toEqual(['start ["v=0 offer",false]']);
    expect(calls('relayed')).toEqual([`relayed ["${CALL}",["r1"]]`]);
    expect(made.some((m) => m.startsWith('talk'))).toBe(false);
    expect(useVoice.getState().talk).toBeUndefined();
    peerOn.event?.({ type: 'input_transcript.added', item: { text: 'hello' } });
    await flush();
    expect(calls('events')).toHaveLength(1);
    await useVoice.getState().toggleMute();
    expect(made).toContain('peer muted true');
  });

  it('still silences the speaker itself on barge-in', async () => {
    useVoice.setState({ status: status() });
    api.start = { call: callView(), answer: 'v=0 answer' };
    api.poll = callView();
    await useVoice.getState().start();
    expect(made[0]).toBe('peer webrtc');
    peerOn.output?.(0.5);
    peerOn.level?.(0.5);
    await new Promise((r) => setTimeout(r, 170));
    peerOn.level?.(0.5);
    expect(made).toContain('peer silence true');
  });
});

// ---------------------------------------------------------------- what the owner sees

/**
 * renderToStaticMarkup reads a zustand store's first state (its server snapshot), not its current one, so the view's
 * cases write their state into that first state object.
 */
function show(state: Partial<ReturnType<typeof useVoice.getState>>): string {
  Object.assign(useVoice.getInitialState(), { status: status(), phase: 'idle', call: undefined, talk: undefined, error: undefined, muted: false, level: 0, out: 0 }, state);
  return renderToStaticMarkup(createElement(VoiceCallBody, {}));
}
const lines = [
  { id: 't1', speaker: 'you' as const, text: 'Have them look into it', startMs: 0, endMs: 800 },
  { id: 't2', speaker: 'assistant' as const, text: 'I will ask the build team to', startMs: 1000, endMs: 1800 },
];

describe('the call view on the talk path', () => {
  it('while the call starts, says what it waits for: the voice loading, about a minute the first time after the PC starts', () => {
    // 2026-11-23, after the first real run: the audio.cpp host loads Drama 3 before the call goes live, and says so
    const loading = 'Loading the voice (Drama 3) into the graphics card: about 10 seconds, or about a minute the first time after the PC starts.';
    const html = show({ phase: 'starting', call: callView({ path: 'talk', state: 'starting', liveAt: undefined, activity: [
      { id: 'a2', at: '2026-11-17T10:00:02.000Z', kind: 'status', outcome: 'pending', text: loading },
      { id: 'a1', at: '2026-11-17T10:00:01.000Z', kind: 'status', outcome: 'pending', text: 'Starting the audio.cpp server.' },
    ] }) });
    expect(html).toContain(`<p class="faint small vc-empty" role="status">${loading}</p>`);
    expect(html).not.toContain('Speak when you hear the greeting');
    // under the orb, the step in a few words
    expect(html).toContain('Loading the voice (Drama 3) into the graphics card…');
    expect(html).not.toContain('Connecting…');
    // live, the greeting hint is back
    expect(show({ phase: 'live', call: callView({ path: 'talk' }) })).toContain('Speak when you hear the greeting');
  });

  it('shows the brain at work on the orb, each reply\'s delivery, a cut reply and an error line', () => {
    const html = show({
      phase: 'live',
      call: callView({ path: 'talk', transcript: [lines[0]!] }),
      talk: { state: 'thinking', lines: [lines[1]!], delivery: { t2: { text: 'steady, reassuring', applied: true } }, cut: { t2: true }, note: true },
      error: 'The speech server is not answering.',
    });
    expect(html).toContain('Thinking…');
    expect(html).toContain('vc-orb m-thinking');
    expect(html).toMatch(/<b>Voice<\/b><span class="vc-delivery"[^>]*>steady, reassuring<\/span><span class="vc-delivery vc-cut">cut off<\/span>/);
    expect(html).toContain('class="vc-msg s-assistant cut"');
    expect(html).toContain('Have them look into it');
    expect(html).toMatch(/<p class="vc-error" role="alert">The speech server is not answering.<\/p>/);
    expect(html).toContain('Headphones keep the voice from hearing itself.');
    expect(html).toContain('Voice talk · 0:12');
    expect(html).not.toContain('ChatGPT subscription');
  });

  it('says listening, hearing and speaking as the service reports them, and the note only until dismissed', () => {
    const talk = { lines: [], delivery: {}, cut: {}, note: false };
    expect(show({ phase: 'live', call: callView({ path: 'talk' }), talk: { ...talk, state: 'speaking' } })).toContain('Speaking…');
    expect(show({ phase: 'live', call: callView({ path: 'talk' }), talk: { ...talk, state: 'hearing' } })).toContain('Hearing you…');
    const listening = show({ phase: 'live', call: callView({ path: 'talk' }), talk: { ...talk, state: 'listening' } });
    expect(listening).toContain('Listening…');
    expect(listening).not.toContain('Headphones');
  });

  it('shows none of it on a GPT-Live call', () => {
    const html = show({ phase: 'live', call: callView({ transcript: lines }), talk: { state: 'thinking', lines: [], delivery: { t2: { text: 'calm', applied: true } }, cut: { t2: true }, note: true } });
    expect(html).toContain('ChatGPT subscription · 0:12');
    expect(html).not.toContain('vc-delivery');
    expect(html).not.toContain('Headphones');
    expect(html).not.toContain('Thinking…');
    expect(html).toContain('vc-orb m-live');
  });
});

describe('the talk view\'s parts', () => {
  it('merges the streamed transcript over the polled one, newest form first', () => {
    const polled = [lines[0]!, { ...lines[1]!, text: 'I will' }];
    const streamed = [lines[1]!, { id: 't3', speaker: 'app' as const, text: 'Sent to the build team.', startMs: 2000, endMs: 2000 }];
    expect(mergeTalkLines(polled, streamed).map((l) => l.text)).toEqual(['Have them look into it', 'I will ask the build team to', 'Sent to the build team.']);
    expect(mergeTalkLines(polled)).toEqual(polled);
  });

  it('shows each line once: a socket line and the poll\'s copy share the call\'s id; a reply cut before it was heard shows nowhere', () => {
    // as a talk call's socket and poll hand them over since 2026-11-23: the owner's line under the call's id, the reply
    // under its reply id, the app's question under the id the call gave the voice
    const polled = [
      { id: 't1', speaker: 'you' as const, text: 'what needs me', startMs: 0, endMs: 900 },
      { id: 'reply-d2', speaker: 'assistant' as const, text: 'Nothing needs you.', startMs: 1000, endMs: 1800 },
      { id: 't3', speaker: 'app' as const, text: 'Send it? Say yes to confirm, or press Confirm.', startMs: 1900, endMs: 1900 },
    ];
    const streamed = polled.map((l) => ({ ...l }));
    expect(mergeTalkLines(polled, streamed).map((l) => l.id)).toEqual(['t1', 'reply-d2', 't3']);
    // the socket's copy of a line still being written wins, still once
    expect(mergeTalkLines(polled.slice(0, 1), [polled[0]!, { ...polled[1]!, text: 'Nothing' }]).map((l) => l.text)).toEqual(['what needs me', 'Nothing']);
    // a reply the owner spoke over before any of it played: the call leaves it out, and the socket's empty line is dropped
    expect(mergeTalkLines(polled.slice(0, 1), [polled[0]!, { ...polled[1]!, text: '' }]).map((l) => l.id)).toEqual(['t1']);
  });

  it('words each state', () => {
    expect(['connecting', 'listening', 'hearing', 'thinking', 'speaking'].map((s) => talkCaption(s as never, false, false))).toEqual(['Getting the voice ready…', 'Listening…', 'Hearing you…', 'Thinking…', 'Speaking…']);
    expect(talkCaption('listening', true, false)).toBe('Speaking…');
  });

  // 2026-11-18: the owner could not get a call's transcript out of the app to show it
  it('copies the transcript as plain text: You, Voice or Lattice Aspect per line, in order, a cut reply marked; nothing else', async () => {
    const all = [...lines, { id: 't3', speaker: 'app' as const, text: 'Create the task?  Say yes.', startMs: 2000, endMs: 2000 }, { id: 't4', speaker: 'assistant' as const, text: '  ', startMs: 2100, endMs: 2100 }];
    const talk = { state: 'listening' as const, lines: [], delivery: { t2: { text: 'warm', applied: true } }, cut: { t2: true as const }, note: false };
    expect(transcriptText(all, talk)).toBe('You: Have them look into it\nVoice: I will ask the build team to (cut off)\nLattice Aspect: Create the task? Say yes.');
    // GPT-Live: no talk view, no marks
    expect(transcriptText(lines)).toBe('You: Have them look into it\nVoice: I will ask the build team to');
    const wrote: string[] = [];
    expect(await copyTranscript(lines, undefined, async (t) => { wrote.push(t); })).toEqual({ ok: true, text: 'Copied' });
    expect(wrote).toEqual(['You: Have them look into it\nVoice: I will ask the build team to']);
    // the clipboard refusing is said, in its words
    expect(await copyTranscript(lines, undefined, async () => { throw new DOMException('Document is not focused.', 'NotAllowedError'); })).toEqual({ ok: false, text: 'Not copied: Document is not focused.' });
    expect(await copyTranscript([], undefined, async () => undefined)).toEqual({ ok: false, text: 'Not copied: there is nothing in it yet' });
  });

  it('offers Copy transcript beside the transcript on a talk call, a GPT-Live call and one that has just ended', () => {
    const copy = /<button type="button" class="btn sm ghost" title="Copies the conversation as plain text. Nothing is saved or sent anywhere.">.*Copy transcript<\/button>/;
    expect(show({ phase: 'live', call: callView({ path: 'talk', transcript: lines }), talk: { state: 'listening', lines: [], delivery: {}, cut: {}, note: false } })).toMatch(copy);
    expect(show({ phase: 'live', call: callView({ transcript: lines }) })).toMatch(copy);
    expect(show({ phase: 'ended', call: callView({ transcript: lines, state: 'closed', closeReason: 'ended', endedAt: new Date().toISOString() }) })).toMatch(copy);
    // with nothing said yet there is nothing to copy
    expect(show({ phase: 'live', call: callView({ path: 'talk' }), talk: { state: 'listening', lines: [], delivery: {}, cut: {}, note: false } })).not.toContain('Copy transcript');
  });

  it('marks a delivery the engine did not use as shown, not applied', () => {
    const html = renderToStaticMarkup(createElement(Transcript, { lines: [lines[1]!], talk: { state: 'speaking', lines: [], delivery: { t2: { text: 'warm', applied: false } }, cut: {}, note: false } }));
    expect(html).toContain('this speech engine does not use it');
    expect(html).not.toContain('cut off');
  });

  it('no silent waits (2026-11-27): while waiting for microphone permission, both call view and dock say so and Cancel is enabled', async () => {
    let releaseMic!: () => void;
    voiceTransports.talk = () => ({
      micLabel: 'Desk mic',
      open: () => new Promise<void>((r) => { releaseMic = r; }),
      connect: () => undefined,
      setMuted: () => undefined,
      close: () => { made.push('talk closed'); },
    });
    useVoice.setState({ status: status({ path: 'talk' }) });
    const starting = useVoice.getState().start();
    expect(useVoice.getState().phase).toBe('starting');
    expect(useVoice.getState().startStage).toBe('mic');

    const bodyHtml = show(useVoice.getState());
    expect(bodyHtml).toContain('Waiting for microphone');
    expect(bodyHtml).toContain('Allow the microphone');
    expect(bodyHtml).toContain(MIC_WAIT_CAPTION);
    expect(bodyHtml).toContain(MIC_WAIT_FEED);
    // Cancel button is NOT disabled while waiting for microphone permission
    expect(bodyHtml).toMatch(/<button class="vc-round end" title="Cancel starting the call">/);

    const dockHtml = renderToStaticMarkup(createElement(VoiceDock));
    expect(dockHtml).toContain(MIC_WAIT_CAPTION);
    expect(connectingCaption('mic')).toBe(MIC_WAIT_CAPTION);

    // Cancelling while waiting for mic returns immediately to idle and discards the late mic resolution
    await useVoice.getState().end();
    expect(useVoice.getState().phase).toBe('idle');
    expect(useVoice.getState().startStage).toBeUndefined();
    releaseMic();
    await starting;
    expect(useVoice.getState().phase).toBe('idle');
    expect(made).toContain('talk closed');
  });

  it('denied microphone permission and startup failure stop cleanly with plain errors (never stuck on Connecting)', async () => {
    voiceTransports.talk = () => ({
      micLabel: '',
      open: async () => { throw new DOMException('Permission denied', 'NotAllowedError'); },
      connect: () => undefined,
      setMuted: () => undefined,
      close: () => undefined,
    });
    useVoice.setState({ status: status({ path: 'talk' }) });
    await useVoice.getState().start();
    expect(useVoice.getState().phase).toBe('idle');
    expect(useVoice.getState().error).toBe(micErrorWords(new DOMException('Permission denied', 'NotAllowedError')));
    expect(useVoice.getState().error).toMatch(/Microphone permission was denied/);

    // Server start_failed error surfaces in VoiceCallBody even if v.error was empty
    const failedHtml = show({
      phase: 'ended',
      error: undefined,
      status: status({ path: 'talk' }),
      call: callView({ path: 'talk', state: 'closed', closeReason: 'start_failed', error: 'The speech model did not fit in the memory of Vulkan0.' }),
    });
    expect(failedHtml).toContain('The speech model did not fit in the memory of Vulkan0.');
    expect(failedHtml).toContain('Ended · could not start');
  });

  it('warm speech server notice in VoiceCallBody shows card, memory and one-press unload', async () => {
    const warmUntil = new Date(Date.now() + 10 * 60_000).toISOString();
    const warmStatus = status({
      path: 'talk',
      speechServer: { engine: 'speechcpp', state: 'warm', device: 'AMD Radeon AI PRO R9700 (Vulkan2)', memory: 'about 22 GB of the card', warmUntil, users: 0 },
    });
    const html = show({ phase: 'idle', status: warmStatus, call: undefined });
    expect(html).toContain('speech.cpp is still loaded on AMD Radeon AI PRO R9700 (Vulkan2) (about 22 GB of the card)');
    expect(html).toContain('Unload speech server');

    useVoice.setState({ phase: 'idle', status: warmStatus, call: undefined });
    api.poll = status({ path: 'talk' });
    await useVoice.getState().unloadSpeech();
    expect(calls('unloadSpeech')).toHaveLength(1);
    expect(useVoice.getState().status?.speechServer).toBeUndefined();

    // N2 & F5: desktop mic wording uses Windows Privacy settings (never browser address bar), and Voice setup button renders when wired
    expect(micErrorWords(new DOMException('Permission denied', 'NotAllowedError'), true)).toContain('Windows Privacy & security › Microphone');
    expect(connectingCaption('mic', undefined, true)).toBe('Checking microphone access…');
    Object.assign(useVoice.getInitialState(), { status: status({ path: 'talk' }), phase: 'idle', call: undefined, talk: undefined, error: undefined });
    const withSetupBtn = renderToStaticMarkup(createElement(VoiceCallBody, { onOpenSetup: () => undefined, onOpenSettings: () => undefined }));
    expect(withSetupBtn).toContain('Voice setup');
    expect(withSetupBtn).toContain('Voice settings');
  });
});
