import { CALL_LIMITS } from '@shared/collab/call';

/**
 * Connection quality, adaptive sending, and the call's diagnostics in words (package 6A). Pure, so each rule is tested
 * without a browser. Diagnostics keep four things apart, because each has a different remedy: capture and device
 * permission (this PC's microphone, camera or screen), the peer connection (the route between two devices), TURN access
 * (the relay server for media, when one is configured), and output routing (where the sound plays).
 */

export type Quality = 'good' | 'fair' | 'poor' | 'unknown';

/** From one peer connection's numbers (round trip in seconds, the share of audio packets lost, jitter in seconds). */
export function qualityOf(s: { rtt: number | null; loss: number | null; jitter: number | null }): Quality {
  if (s.rtt === null && s.loss === null && s.jitter === null) return 'unknown';
  const rtt = s.rtt ?? 0, loss = s.loss ?? 0, jitter = s.jitter ?? 0;
  if (rtt > 0.4 || loss > 0.08 || jitter > 0.06) return 'poor';
  if (rtt > 0.2 || loss > 0.02 || jitter > 0.03) return 'fair';
  return 'good';
}

export const QUALITY_WORDS: Record<Quality, string> = { good: 'Good connection', fair: 'Fair connection', poor: 'Poor connection', unknown: 'Measuring the connection' };

/** The numbers qualityOf reads, from a peer connection's stats report (the selected candidate pair, inbound audio). */
export function readStats(report: Iterable<[string, Record<string, unknown>]> | { forEach(cb: (v: Record<string, unknown>) => void): void }, previous?: { lost: number; received: number }):
  { rtt: number | null; loss: number | null; jitter: number | null; lost: number; received: number; relayed: boolean } {
  let rtt: number | null = null, jitter: number | null = null, lost = 0, received = 0, relayed = false;
  const pairs: Record<string, unknown>[] = [], candidates = new Map<string, Record<string, unknown>>();
  const each = (v: Record<string, unknown>) => {
    if (v.type === 'candidate-pair' && (v.nominated || v.selected) && v.state === 'succeeded') pairs.push(v);
    if (v.type === 'local-candidate') candidates.set(String(v.id), v);
    if (v.type === 'inbound-rtp' && v.kind === 'audio') {
      lost += Number(v.packetsLost ?? 0); received += Number(v.packetsReceived ?? 0);
      if (typeof v.jitter === 'number') jitter = Math.max(jitter ?? 0, v.jitter);
    }
  };
  if ('forEach' in report && typeof report.forEach === 'function') report.forEach(each);
  else for (const [, v] of report as Iterable<[string, Record<string, unknown>]>) each(v);
  const pair = pairs[0];
  if (pair && typeof pair.currentRoundTripTime === 'number') rtt = pair.currentRoundTripTime;
  if (pair && candidates.get(String(pair.localCandidateId))?.candidateType === 'relay') relayed = true;
  const dl = lost - (previous?.lost ?? 0), dr = received - (previous?.received ?? 0);
  const loss = dl + dr > 0 ? Math.max(0, dl) / (Math.max(0, dl) + Math.max(0, dr)) : null;
  return { rtt, loss, jitter, lost, received, relayed };
}

/**
 * The most a device sends of a camera or a screen to each peer, in bits per second. A mesh sends one copy per peer, so
 * the more people in the call, the less each copy gets; a poor link halves it again. Audio is never reduced (Opus at the
 * browser's own rate is about 32 kbit/s a peer). Measured shape for eight people: a camera at most 7 × 300 kbit/s up.
 */
export function bitrateFor(kind: 'camera' | 'screen', participants: number, quality: Quality): number {
  const n = Math.max(1, Math.min(CALL_LIMITS.participants, participants) - 1);
  const base = kind === 'screen' ? (n <= 2 ? 2_500_000 : n <= 4 ? 1_500_000 : 1_000_000) : (n <= 2 ? 1_000_000 : n <= 4 ? 600_000 : 300_000);
  return quality === 'poor' ? Math.round(base / 2) : quality === 'fair' ? Math.round(base * 0.75) : base;
}

/** How much a camera is scaled down for that budget (1 keeps it, 2 halves width and height). */
export const scaleFor = (kind: 'camera' | 'screen', bitrate: number): number => (kind === 'screen' ? 1 : bitrate >= 600_000 ? 1 : bitrate >= 300_000 ? 2 : 3);

/** Cameras shown at once before the rest wait behind a Show button (screens are always received). */
export const CAMERAS_SHOWN = 4;

// ---------------------------------------------------------------- diagnostics

export type DiagKind = 'capture' | 'peer' | 'turn' | 'output' | 'signalling';
export interface Diag { kind: DiagKind; state: 'ok' | 'warn' | 'bad' | 'idle'; words: string }

export const DIAG_TITLES: Record<DiagKind, string> = {
  capture: 'Microphone, camera and screen on this PC',
  peer: 'Connection to the others',
  turn: 'Media relay (TURN)',
  output: 'Where sound plays',
  signalling: 'Reaching the project\'s host',
};

/** A failure to open the microphone, the camera or a screen, in what the person can do about it. */
export function captureProblem(error: unknown, what: 'microphone' | 'camera' | 'screen'): Diag {
  const name = (error as { name?: string })?.name ?? '';
  const words = name === 'NotAllowedError' || name === 'SecurityError'
    ? what === 'screen' ? 'Sharing was cancelled or not allowed. Pick a window or screen to share it.' : `Lattice Aspect was not allowed to use the ${what}. Allow it in Windows Settings › Privacy & security › ${what === 'camera' ? 'Camera' : 'Microphone'}, then try again.`
    : name === 'NotFoundError' || name === 'OverconstrainedError'
      ? `No ${what} was found${name === 'OverconstrainedError' ? ' that matches the one chosen' : ''}. Connect one, or choose another under Devices.`
      : name === 'NotReadableError' || name === 'AbortError'
        ? `The ${what} is in use by another program or could not start. Close the other program, or choose another under Devices.`
        : `The ${what} could not be opened.`;
  return { kind: 'capture', state: 'bad', words };
}

/** A peer connection's state, in words; a failed one with TURN configured points at TURN access when TURN itself refused. */
export function peerWords(state: string, o: { turnConfigured: boolean; turnErrors: number; relayed: boolean }): { peer: Diag; turn: Diag } {
  const turn: Diag = !o.turnConfigured
    ? { kind: 'turn', state: 'idle', words: 'No TURN server is configured, so devices behind strict networks may not reach each other. Add one under Call servers.' }
    : o.turnErrors > 0
      ? { kind: 'turn', state: 'bad', words: 'The TURN server refused or did not answer (its address, a firewall, or credentials that expired). Media goes direct where it can.' }
      : { kind: 'turn', state: 'ok', words: o.relayed ? 'Media goes through the TURN server.' : 'The TURN server is available, but media goes direct.' };
  const peer: Diag = state === 'connected'
    ? { kind: 'peer', state: 'ok', words: 'Connected.' }
    : state === 'connecting' || state === 'new'
      ? { kind: 'peer', state: 'warn', words: 'Connecting…' }
      : state === 'disconnected'
        ? { kind: 'peer', state: 'warn', words: 'The connection dropped for a moment. Trying again.' }
        : state === 'failed'
          ? { kind: 'peer', state: 'bad', words: o.turnConfigured ? 'No route between the devices worked, not even through the TURN server.' : 'No direct route between the devices worked. A TURN server lets devices behind strict networks reach each other.' }
          : { kind: 'peer', state: 'idle', words: 'Not connected.' };
  return { peer, turn };
}

/** Where sound plays: chosen output, the platform's default, or a failure to switch. */
export function outputWords(o: { canChoose: boolean; chosen: string | null; error?: unknown }): Diag {
  if (o.error) return { kind: 'output', state: 'bad', words: 'Sound couldn’t go to the chosen speaker, so it plays on the default one. Choose another under Devices.' };
  if (!o.canChoose) return { kind: 'output', state: 'ok', words: 'Sound plays on the default speaker. This window can’t choose another.' };
  return { kind: 'output', state: 'ok', words: o.chosen ? 'Sound plays on the speaker chosen under Devices.' : 'Sound plays on the default speaker.' };
}

/** A refusal from the call's routes, in words: the host out of reach is not a media problem. */
export function signallingWords(code: string | null | undefined, message: string | null | undefined): Diag {
  if (!code) return { kind: 'signalling', state: 'ok', words: 'Reached.' };
  if (code === 'NOT_CONNECTED' || code === 'ENGINE_NOT_RUNNING' || code === 'ENGINE_TIMEOUT') return { kind: 'signalling', state: 'warn', words: `${message ?? 'The project\'s host is out of reach.'} Text and project work are not affected.` };
  return { kind: 'signalling', state: 'bad', words: message ?? 'The call could not be reached.' };
}
