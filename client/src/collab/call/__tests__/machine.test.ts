import { describe, expect, it } from 'vitest';
import { IDLE, captureOf, captureWords, micLive, reduceCall, wantedCaptures, type CallAction, type CallState } from '../machine';

/**
 * The page's call state machine (package 6A): joining needs no camera; camera and screen are on only after the person turns
 * them on; a reconnect never restarts a capture the person stopped; leaving or being taken out stops everything; recording
 * stops when the room turns it off. Node, no DOM.
 */

const run = (...actions: CallAction[]): CallState => actions.reduce(reduceCall, IDLE);

describe('joining', () => {
  it('needs no camera: a join opens the microphone (or nothing) and nothing else', () => {
    const s = run({ t: 'join', mic: 'on' });
    expect(wantedCaptures(s)).toEqual({ mic: true, camera: false, screen: false, recording: false });
    expect(captureOf(run({ t: 'join', mic: 'off' }, { t: 'joined', page: 'pg_1' }))).toEqual({ audio: 'off', camera: false, screen: false, recording: false });
    // a camera asked for outside a call is refused, and nothing is captured before joining
    expect(wantedCaptures(run({ t: 'camera', on: true }))).toEqual({ mic: false, camera: false, screen: false, recording: false });
    expect(captureWords(IDLE)).toEqual([]);
  });

  it('camera and screen only once turned on in the call, and the capture words say so', () => {
    const s = run({ t: 'join', mic: 'on' }, { t: 'joined', page: 'pg_1' }, { t: 'camera', on: true }, { t: 'screen', on: true, name: 'Notes — Lattice' });
    expect(wantedCaptures(s)).toEqual({ mic: true, camera: true, screen: true, recording: false });
    expect(captureWords(s)).toEqual(['Microphone live', 'Camera on', 'Sharing “Notes — Lattice”']);
  });
});

describe('a reconnect', () => {
  it('never restarts a camera or screen the person stopped, and keeps what they left on', () => {
    let s = run({ t: 'join', mic: 'on' }, { t: 'joined', page: 'pg_1' }, { t: 'camera', on: true }, { t: 'screen', on: true, name: 'Screen 1' });
    s = reduceCall(s, { t: 'camera', on: false }); // stopped by the person
    s = reduceCall(s, { t: 'capture-ended', what: 'screen' }); // stopped from the browser's or the shell's own stop
    s = reduceCall(s, { t: 'link-lost' });
    expect(s.phase).toBe('reconnecting');
    s = reduceCall(s, { t: 'removed', reason: 'host-lost' });
    s = reduceCall(s, { t: 'link-back' });
    expect(s.phase).toBe('joined');
    expect(wantedCaptures(s)).toEqual({ mic: true, camera: false, screen: false, recording: false });
    // with the camera left on through the drop, it is still on afterwards
    let t = run({ t: 'join', mic: 'muted' }, { t: 'joined', page: 'pg_2' }, { t: 'camera', on: true }, { t: 'link-lost' }, { t: 'link-back' });
    expect([t.intent.camera, t.intent.mic]).toEqual([true, 'muted']);
    t = reduceCall(t, { t: 'joined', page: 'pg_2' });
    expect(t.intent.camera).toBe(true);
  });

  it('leaving, being taken out or replaced stops every capture; a lost host is only a reconnect', () => {
    const on = run({ t: 'join', mic: 'on' }, { t: 'joined', page: 'pg_1' }, { t: 'camera', on: true }, { t: 'screen', on: true }, { t: 'policy', recordingAllowed: true }, { t: 'recording', on: true });
    for (const a of [{ t: 'leave' }, { t: 'removed', reason: 'access-removed' }, { t: 'removed', reason: 'replaced' }] as CallAction[]) {
      const s = reduceCall(on, a);
      expect([a, s.phase, s.intent.camera, s.intent.screen, s.intent.recording, s.page]).toEqual([a, 'idle', false, false, false, null]);
      expect(wantedCaptures(s).mic).toBe(false);
    }
    expect(reduceCall(on, { t: 'removed', reason: 'access-removed' }).note).toMatch(/taken out of the call/);
    expect(reduceCall(on, { t: 'removed', reason: 'host-lost' }).phase).toBe('reconnecting');
    expect(reduceCall(on, { t: 'removed', reason: 'host-lost' }).intent.camera).toBe(true);
  });
});

describe('the microphone and recording', () => {
  it('mute and push-to-talk decide whether the microphone sends, and say so', () => {
    let s = run({ t: 'join', mic: 'on' }, { t: 'joined', page: 'pg_1' });
    expect(micLive(s.intent)).toBe(true);
    s = reduceCall(s, { t: 'push-to-talk', on: true });
    expect([micLive(s.intent), captureOf(s).audio, captureWords(s)[0]]).toEqual([false, 'muted', 'Microphone: hold to talk']);
    s = reduceCall(s, { t: 'hold', held: true });
    expect([micLive(s.intent), captureOf(s).audio]).toEqual([true, 'on']);
    s = reduceCall(s, { t: 'mic', value: 'muted' });
    expect(micLive(s.intent)).toBe(false);
  });

  it('recording stops the moment the room no longer allows it', () => {
    let s = run({ t: 'join', mic: 'on' }, { t: 'joined', page: 'pg_1' }, { t: 'recording', on: true });
    expect(wantedCaptures(s).recording).toBe(true);
    s = reduceCall(s, { t: 'policy', recordingAllowed: false });
    expect([s.intent.recording, wantedCaptures(s).recording]).toEqual([false, false]);
  });
});
