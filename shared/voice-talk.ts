import { z } from 'zod/v3';
import type { VoiceCloseReason, VoiceTranscriptLine } from './voice.js';

/**
 * Voice talk's audio socket (2026-11-17; qa/voice-proof/BUILD-PLAN.md): what the page and the service say to each other
 * during a talk call. One WebSocket per call, opened by the page that owns the call, on this PC or through the remote
 * door. Two kinds of message travel on it:
 *
 * - Binary frames carry audio, both ways, each with a 12-byte header (little-endian): byte 0 the kind (1 the
 *   microphone, up; 2 speech, down), byte 1 the frame version (1), bytes 2-3 zero, bytes 4-7 the sample rate, bytes 8-11
 *   the frame's sequence number; then 16-bit little-endian mono PCM. The microphone sends 20 ms frames at 16 kHz. Speech
 *   comes at the engine's own rate (44.1 kHz for Drama 3, 24 kHz for others), which every chunk carries, so audio already
 *   queued keeps its own rate when the next piece's differs.
 * - Text frames carry one JSON message each, of the types below; anything else is refused with an error.
 *
 * Nothing on this socket is a secret, a key or a path: transcript lines, the brain's delivery words, states and errors in
 * plain words only.
 */
export const TALK_PROTOCOL = 1;
export const TALK_FRAME_VERSION = 1;
export const TALK_FRAME_HEADER_BYTES = 12;
export const TALK_FRAME_KIND = { mic: 1, speech: 2 } as const;
export type TalkFrameKind = keyof typeof TALK_FRAME_KIND;
/** The microphone's frames: 16 kHz, 20 ms (320 samples). */
export const TALK_MIC = { rate: 16_000, frameSamples: 320 } as const;
/** No frame carries more than one second at 48 kHz. */
export const TALK_MAX_FRAME_SAMPLES = 48_000;
/** Sample rates a frame may name. */
export const TALK_MIN_RATE = 8_000;
export const TALK_MAX_RATE = 48_000;

export interface TalkFrame {
  kind: TalkFrameKind;
  rate: number;
  seq: number;
  /** 16-bit little-endian mono PCM bytes (an even count). */
  pcm: Uint8Array;
}

/** One audio frame as sent: the header, then the PCM. */
export function encodeTalkFrame(frame: TalkFrame): Uint8Array {
  const out = new Uint8Array(TALK_FRAME_HEADER_BYTES + frame.pcm.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, TALK_FRAME_KIND[frame.kind]);
  view.setUint8(1, TALK_FRAME_VERSION);
  view.setUint32(4, frame.rate, true);
  view.setUint32(8, frame.seq >>> 0, true);
  out.set(frame.pcm, TALK_FRAME_HEADER_BYTES);
  return out;
}

/** A frame as received, or null when it is not one this version knows: wrong kind or version, a rate out of range, an odd
 * or too long PCM part. The PCM is a view of the bytes received, not a copy. */
export function decodeTalkFrame(data: Uint8Array): TalkFrame | null {
  if (data.byteLength < TALK_FRAME_HEADER_BYTES) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const kind = view.getUint8(0) === TALK_FRAME_KIND.mic ? 'mic' : view.getUint8(0) === TALK_FRAME_KIND.speech ? 'speech' : null;
  const rate = view.getUint32(4, true), bytes = data.byteLength - TALK_FRAME_HEADER_BYTES;
  if (!kind || view.getUint8(1) !== TALK_FRAME_VERSION || view.getUint16(2, true) !== 0) return null;
  if (rate < TALK_MIN_RATE || rate > TALK_MAX_RATE || bytes % 2 !== 0 || bytes / 2 > TALK_MAX_FRAME_SAMPLES) return null;
  return { kind, rate, seq: view.getUint32(8, true), pcm: data.subarray(TALK_FRAME_HEADER_BYTES) };
}

/**
 * Where a talk call stands, as the page shows it: connecting (the ears, the brain and the voice are being made ready),
 * listening, hearing (the owner is speaking), thinking (the brain is working on a request), speaking, closed.
 */
export const TALK_STATES = ['connecting', 'listening', 'hearing', 'thinking', 'speaking', 'closed'] as const;
export type TalkState = (typeof TALK_STATES)[number];

/** Why queued speech is dropped: the owner spoke over it, interrupted it on the page, muted, or the call ended. */
export const TALK_CUT_REASONS = ['barge-in', 'interrupted', 'muted', 'ended'] as const;
export type TalkCutReason = (typeof TALK_CUT_REASONS)[number];

/** What went wrong, by part: a message the service could not read, a page that does not own the call, the ears, the
 * brain, the speech engine, a second socket for the same call, anything else. */
export const TALK_ERROR_CODES = ['bad_message', 'not_owner', 'ears', 'brain', 'speech', 'busy', 'internal'] as const;
export type TalkErrorCode = (typeof TALK_ERROR_CODES)[number];

// ---------------------------------------------------------------- page to service (text frames)

export type TalkClientMessage =
  /** The first message: which call, which protocol, and the microphone's format. */
  | { type: 'hello'; protocol: number; callId: string; mic: { rate: number; frameSamples: number } }
  /** The player has played every speech frame up to `seq`; `drained` when nothing is left queued. */
  | { type: 'played'; seq: number; drained: boolean };

const seqSchema = z.number().int().min(0).max(0xffff_ffff);

export const talkClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocol: z.number().int().min(1).max(100),
    callId: z.string().regex(/^vc_[a-f0-9]{16}$/),
    mic: z.object({ rate: z.number().int().min(TALK_MIN_RATE).max(TALK_MAX_RATE), frameSamples: z.number().int().min(1).max(TALK_MAX_FRAME_SAMPLES) }).strict(),
  }).strict(),
  z.object({ type: z.literal('played'), seq: seqSchema, drained: z.boolean() }).strict(),
]);

// ---------------------------------------------------------------- service to page (text frames)

export type TalkServerMessage =
  /** The answer to hello: the call is this page's and audio may flow. */
  | { type: 'ready'; protocol: number; callId: string; mic: { rate: number; frameSamples: number } }
  /** The call's state; `reason` once it is closed. */
  | { type: 'state'; state: TalkState; muted: boolean; reason?: VoiceCloseReason }
  /**
   * A transcript line, sent again as it grows: the owner's words once heard, the brain's reply as it streams, the app's
   * own lines. `final` when it will not change again; `cut` when the owner spoke over a reply before it was all said.
   */
  | { type: 'transcript'; line: VoiceTranscriptLine; final: boolean; cut?: boolean }
  /** How the brain asked a reply to be said (shown small beside it); `applied` when the chosen engine uses it. */
  | { type: 'delivery'; lineId: string; text: string; applied: boolean }
  /** Drop every queued speech frame from `fromSeq` on, and stop playing. */
  | { type: 'cut'; fromSeq: number; reason: TalkCutReason }
  /** Something went wrong, in plain words; `fatal` when the call ends with it. */
  | { type: 'error'; code: TalkErrorCode; message: string; fatal: boolean };

const lineSchema = z.object({
  id: z.string().max(40),
  speaker: z.enum(['you', 'assistant', 'app']),
  text: z.string().max(8000),
  startMs: z.number().min(0),
  endMs: z.number().min(0),
}).strict();

const closeReasons = ['ended', 'page_closed', 'connection_lost', 'worker_stopped', 'inactive', 'abandoned', 'call_limit', 'daily_limit', 'revoked', 'disabled', 'shutdown', 'start_failed'] as const satisfies readonly VoiceCloseReason[];

export const talkServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), protocol: z.number().int().min(1), callId: z.string().max(40), mic: z.object({ rate: z.number().int(), frameSamples: z.number().int() }).strict() }).strict(),
  z.object({ type: z.literal('state'), state: z.enum(TALK_STATES), muted: z.boolean(), reason: z.enum(closeReasons).optional() }).strict(),
  z.object({ type: z.literal('transcript'), line: lineSchema, final: z.boolean(), cut: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('delivery'), lineId: z.string().max(40), text: z.string().max(200), applied: z.boolean() }).strict(),
  z.object({ type: z.literal('cut'), fromSeq: seqSchema, reason: z.enum(TALK_CUT_REASONS) }).strict(),
  z.object({ type: z.literal('error'), code: z.enum(TALK_ERROR_CODES), message: z.string().max(500), fatal: z.boolean() }).strict(),
]);

// the schemas and the types say the same thing (a change to one without the other fails the typecheck)
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameClient: Same<z.infer<typeof talkClientMessageSchema>, TalkClientMessage> = true;
const sameServer: Same<z.infer<typeof talkServerMessageSchema>, TalkServerMessage> = true;
void sameClient; void sameServer;
