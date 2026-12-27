import type { CallCapture, CallLeftReason } from '@shared/collab/call';

/**
 * The page's side of a shared call as a pure state machine (package 6A): whether this page is joining, in the call,
 * reconnecting or out of it, and what the person asked it to capture. Every effect (the microphone, the camera, the
 * screen, the peer connections) follows from this state, never the other way round, so the rules below hold however the
 * network behaves:
 *
 * - Joining never needs a camera: a join starts with the microphone only (or none), camera and screen off.
 * - Camera and screen are on only after the person turns them on, and off the moment they stop them, or the browser or
 *   the shell ends the capture (the track ended), or they leave, or the host takes them out of the call.
 * - A reconnect changes the phase only. What the person captures stays exactly as they last set it: a camera or screen
 *   they stopped is never started again by a reconnect.
 * - Recording runs only while the room allows it; when the room turns it off, it stops.
 */

export type CallPhase = 'idle' | 'joining' | 'joined' | 'reconnecting' | 'failed';

export interface CaptureIntent {
  /** The microphone: live, muted, or not used at all (listening only). */
  mic: 'on' | 'muted' | 'off';
  /** Push-to-talk: the microphone is live only while the talk key or button is held. */
  pushToTalk: boolean;
  /** Whether the talk key or button is held now. */
  held: boolean;
  camera: boolean;
  screen: boolean;
  /** The source the person picked for the screen share, by the name its platform gives it. */
  screenName: string | null;
  recording: boolean;
}

export interface CallState {
  phase: CallPhase;
  intent: CaptureIntent;
  /** The page id the service gave this page's join (the one that holds the call's signals). */
  page: string | null;
  /** Why the page is out of the call or failed, in words, until the next join. */
  note: string | null;
}

export const START_INTENT: CaptureIntent = { mic: 'on', pushToTalk: false, held: false, camera: false, screen: false, screenName: null, recording: false };
export const IDLE: CallState = { phase: 'idle', intent: START_INTENT, page: null, note: null };

export type CallAction =
  | { t: 'join'; mic: 'on' | 'muted' | 'off' }
  | { t: 'joined'; page: string }
  | { t: 'join-failed'; note: string }
  | { t: 'leave' }
  | { t: 'link-lost' }
  | { t: 'link-back' }
  | { t: 'removed'; reason: CallLeftReason; note?: string }
  | { t: 'mic'; value: 'on' | 'muted' | 'off' }
  | { t: 'push-to-talk'; on: boolean }
  | { t: 'hold'; held: boolean }
  | { t: 'camera'; on: boolean }
  | { t: 'screen'; on: boolean; name?: string | null }
  | { t: 'recording'; on: boolean }
  | { t: 'capture-ended'; what: 'camera' | 'screen' | 'mic' }
  | { t: 'policy'; recordingAllowed: boolean };

const stopped = (i: CaptureIntent): CaptureIntent => ({ ...i, held: false, camera: false, screen: false, screenName: null, recording: false });

export function reduceCall(s: CallState, a: CallAction): CallState {
  const inCall = s.phase === 'joined' || s.phase === 'reconnecting';
  switch (a.t) {
    case 'join':
      if (s.phase === 'joining' || inCall) return s;
      return { phase: 'joining', intent: { ...START_INTENT, mic: a.mic, pushToTalk: s.intent.pushToTalk }, page: null, note: null };
    case 'joined':
      return s.phase === 'joining' || s.phase === 'reconnecting' ? { ...s, phase: 'joined', page: a.page, note: null } : s;
    case 'join-failed':
      return { phase: 'failed', intent: stopped(s.intent), page: null, note: a.note };
    case 'leave':
      return { phase: 'idle', intent: stopped(s.intent), page: null, note: null };
    case 'link-lost':
      return s.phase === 'joined' ? { ...s, phase: 'reconnecting' } : s;
    case 'link-back':
      return s.phase === 'reconnecting' ? { ...s, phase: 'joined' } : s;
    case 'removed':
      // the host let this device go: out of the call, every capture stopped; a lost host is a reconnect, not a removal
      if (a.reason === 'host-lost') return s.phase === 'joined' ? { ...s, phase: 'reconnecting' } : s;
      return { phase: 'idle', intent: stopped(s.intent), page: null, note: a.note ?? (a.reason === 'replaced' ? 'Another Lattice Aspect window took this call over.' : a.reason === 'access-removed' ? 'You were taken out of the call: you may no longer take part in this project\'s call.' : null) };
    case 'mic':
      return { ...s, intent: { ...s.intent, mic: a.value } };
    case 'push-to-talk':
      return { ...s, intent: { ...s.intent, pushToTalk: a.on, held: false } };
    case 'hold':
      return s.intent.pushToTalk ? { ...s, intent: { ...s.intent, held: a.held } } : s;
    case 'camera':
      return inCall || !a.on ? { ...s, intent: { ...s.intent, camera: a.on } } : s;
    case 'screen':
      return inCall || !a.on ? { ...s, intent: { ...s.intent, screen: a.on, screenName: a.on ? a.name ?? null : null } } : s;
    case 'recording':
      return inCall || !a.on ? { ...s, intent: { ...s.intent, recording: a.on } } : s;
    case 'capture-ended':
      if (a.what === 'camera') return { ...s, intent: { ...s.intent, camera: false } };
      if (a.what === 'screen') return { ...s, intent: { ...s.intent, screen: false, screenName: null } };
      return { ...s, intent: { ...s.intent, mic: 'off' } };
    case 'policy':
      return !a.recordingAllowed && s.intent.recording ? { ...s, intent: { ...s.intent, recording: false } } : s;
  }
}

/** Whether the microphone's track sends sound now (the mute and push-to-talk rules). */
export const micLive = (i: CaptureIntent): boolean => i.mic === 'on' && (!i.pushToTalk || i.held);

/** What this device tells everyone it captures (the host shows it to every member who may see the call). */
export function captureOf(s: CallState): CallCapture {
  const i = s.intent;
  return { audio: i.mic === 'off' ? 'off' : micLive(i) ? 'on' : 'muted', camera: i.camera, screen: i.screen, recording: i.recording };
}

/** The local captures that should exist now: none outside a call; inside it, what the person turned on. */
export function wantedCaptures(s: CallState): { mic: boolean; camera: boolean; screen: boolean; recording: boolean } {
  const on = s.phase === 'joined' || s.phase === 'reconnecting' || s.phase === 'joining';
  return { mic: on && s.intent.mic !== 'off', camera: on && s.phase !== 'joining' && s.intent.camera, screen: on && s.phase !== 'joining' && s.intent.screen, recording: on && s.phase !== 'joining' && s.intent.recording };
}

/** What the capture indicator says, in order; empty when nothing is captured. */
export function captureWords(s: CallState): string[] {
  const w = wantedCaptures(s), out: string[] = [];
  if (w.mic) out.push(micLive(s.intent) ? 'Microphone live' : s.intent.pushToTalk ? 'Microphone: hold to talk' : 'Microphone muted');
  if (w.camera) out.push('Camera on');
  if (w.screen) out.push(s.intent.screenName ? `Sharing “${s.intent.screenName}”` : 'Sharing a screen');
  if (w.recording) out.push('You are recording');
  return out;
}
