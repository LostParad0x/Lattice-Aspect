import { z } from 'zod/v3';
import { agentRefSchema, deviceIdSchema, personIdSchema, sharedProjectIdSchema, type AgentRef, type DeviceId, type PersonId } from './ids.js';
import type { DURABILITY_STATES } from './protocol.js';

/**
 * Shared projects package 6A: the shared call (voice, camera, screen sharing; docs/collab/progress/6A.md, BRIEF.md 11).
 *
 * Media never passes through the service or the engine: WebRTC runs in the page, peer to peer, with the STUN and TURN
 * servers the person configured. What passes through the engines is signalling (offers, answers, candidates), who is in
 * the call and what each captures, all over the project's own authenticated channel (`call`, beside `docs`), addressed by
 * the host to members who hold the call scope. Call membership and capture state are presence-like: they live in the
 * host's memory and are never written to the project log. The room's choices about captions, transcripts, recording and
 * sending media to an agent or provider are signed commands (`call.choices.set`), so every participant sees the same
 * policy and who set it.
 *
 * This file holds the bounds, the wire messages between engines, the engine's ops and events (spread into
 * shared/collab/ipc.ts), the route bodies and the views the page reads. It imports no Node module.
 */

// ---------------------------------------------------------------- bounds

export const CALL_LIMITS = {
  /**
   * People in one call. A full mesh: each of n participants sends its audio to n - 1 others, so eight people is 7 Opus
   * streams up and 7 down per device (about 7 × 32 kbit/s each way at the page's audio settings, well under 1 Mbit/s).
   */
  participants: 8,
  /** Shared screens at once: one, so a screen's 1.5 to 2.5 Mbit/s goes up to at most 7 peers from one device. */
  screens: 1,
  /** An SDP offer or answer, in characters (audio, camera and screen with every codec line is about 10 to 20 thousand). */
  sdpChars: 64 * 1024,
  /** One ICE candidate line. */
  candidateChars: 2048,
  /** Signalling messages one device may send per second, and in a burst (candidates come in bursts). */
  signalsPerSecond: 60,
  signalBurst: 240,
  /** Events the service keeps per project for the page to read; past it the oldest go and the page reads the view again. */
  eventsKept: 512,
  /** ICE servers and URLs in the configuration. */
  servers: 8,
  urlChars: 300,
  /** TURN credentials last at least this long and never longer than the maximum (seconds). */
  turnTtlMin: 60,
  turnTtlMax: 3600,
  turnTtlDefault: 600,
  /** Agent utterances remembered for deduplication, per project. */
  utterancesKept: 256,
} as const;

/** The default STUN servers: none. Nothing is contacted for a call unless the person names a server. */
export const DEFAULT_STUN: readonly string[] = [];

// ---------------------------------------------------------------- small shapes

const time = z.number().int().nonnegative().safe();
const words = (max: number) => z.string().max(max);
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const pid = sharedProjectIdSchema;

/**
 * What a device in the call captures, as it says it: its microphone (`on`, `muted`, or `off`: no microphone, listening
 * only), whether its camera is on, whether it shares a screen or window, and whether it records the call. Never the media.
 */
export const callCaptureSchema = z.object({
  audio: z.enum(['on', 'muted', 'off']),
  camera: z.boolean(),
  screen: z.boolean(),
  recording: z.boolean(),
}).strict();
export type CallCapture = z.infer<typeof callCaptureSchema>;
export const IDLE_CAPTURE: CallCapture = { audio: 'off', camera: false, screen: false, recording: false };

/** One peer connection's session, chosen by the page that opened it, so a signal for an older connection is told apart. */
export const signalSessionSchema = z.string().regex(/^[A-Za-z0-9_-]{8,40}$/);
export const SIGNAL_KINDS = ['offer', 'answer', 'candidate', 'bye'] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];
export const iceCandidateSchema = z.object({
  candidate: z.string().max(CALL_LIMITS.candidateChars),
  sdpMid: z.string().max(64).nullable(),
  sdpMLineIndex: z.number().int().min(0).max(64).nullable(),
}).strict();
export type IceCandidate = z.infer<typeof iceCandidateSchema>;
const signalShape = {
  sid: signalSessionSchema,
  type: z.enum(SIGNAL_KINDS),
  sdp: z.string().min(1).max(CALL_LIMITS.sdpChars).nullable(),
  candidate: iceCandidateSchema.nullable(),
};
/** An offer or answer carries an SDP and no candidate; a candidate carries a candidate; a bye carries neither. */
export const signalWellFormed = (s: { type: SignalKind; sdp: string | null; candidate: IceCandidate | null }): boolean =>
  s.type === 'offer' || s.type === 'answer' ? s.sdp !== null && s.candidate === null : s.type === 'candidate' ? s.candidate !== null && s.sdp === null : s.sdp === null && s.candidate === null;

/** An agent's spoken answer: one id per utterance, so a stream replayed after a reconnect is played once. */
export const UTTERANCE_ID_RE = /^utt_[0-9a-f]{32}$/;
export const utteranceIdSchema = z.string().regex(UTTERANCE_ID_RE, 'not an utterance id');

// ---------------------------------------------------------------- the room's choices (signed commands)

export const CALL_CHOICES = ['captions', 'transcript', 'recording', 'mediaToAgents'] as const;
export type CallChoice = (typeof CALL_CHOICES)[number];
export const callChoicesSchema = z.object({ captions: z.boolean(), transcript: z.boolean(), recording: z.boolean(), mediaToAgents: z.boolean() }).strict();
export type CallChoices = z.infer<typeof callChoicesSchema>;
export const DEFAULT_CALL_CHOICES: CallChoices = { captions: false, transcript: false, recording: false, mediaToAgents: false };
/** Who last set each choice (a person), or null while it has its default. */
export const callChoicesBySchema = z.object({ captions: personIdSchema.nullable(), transcript: personIdSchema.nullable(), recording: personIdSchema.nullable(), mediaToAgents: personIdSchema.nullable() }).strict();
export type CallChoicesBy = z.infer<typeof callChoicesBySchema>;

/**
 * Which choices this build can carry out, and why the others stay off. Captions and transcripts need speech recognition
 * and sending media to an agent needs an agent or provider to receive it; this build starts neither in a call, so the
 * host refuses turning them on (a crafted command too) and the page shows the reason. Recording is done by the page of
 * the person who records (their own copy, saved on their own device) and is shown to everyone while it runs.
 */
export const CALL_CHOICE_AVAILABLE: Readonly<Record<CallChoice, { available: boolean; label: string; about: string; unavailable: string | null }>> = {
  captions: { available: false, label: 'Live captions', about: 'Speech shown as text while people talk.', unavailable: 'Captions need a speech recogniser, and Lattice Aspect does not start one in a shared call yet.' },
  transcript: { available: false, label: 'Keep a transcript', about: 'Final transcript segments kept in the project, with speaker and time.', unavailable: 'A transcript needs a speech recogniser, and Lattice Aspect does not start one in a shared call yet.' },
  recording: { available: true, label: 'Recording allowed', about: 'A participant may record the call\'s audio on their own device. Everyone sees who records while it runs.', unavailable: null },
  mediaToAgents: { available: false, label: 'Send call audio to an agent or provider', about: 'An agent or provider hears the call to answer in it.', unavailable: 'No agent or provider receives call audio in this build; real agent voice in a call waits for the owner\'s approval.' },
};

export const callChoicesPayload = z.object({
  captions: z.boolean().optional(), transcript: z.boolean().optional(), recording: z.boolean().optional(), mediaToAgents: z.boolean().optional(),
}).strict().refine((p) => Object.values(p).some((v) => v !== undefined), 'name at least one choice');
export type CallChoicesPayload = z.infer<typeof callChoicesPayload>;

// ---------------------------------------------------------------- the wire between engines (the `call` channel)

/** Someone in the call, as the host tells every member who holds the call scope. Ids, labels and capture state only. */
export const callParticipantSchema = z.object({
  deviceId: deviceIdSchema,
  personId: personIdSchema,
  label: words(120),
  deviceLabel: words(120).nullable(),
  /** The host's clock when they joined (for order only). */
  joinedAt: time,
  capture: callCaptureSchema,
}).strict();
export type CallParticipant = z.infer<typeof callParticipantSchema>;

/** A member's engine to the host's (a request on the `call` channel; the host answers `callAnswerSchema`). */
export const callUpSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('join'), capture: callCaptureSchema }).strict(),
  z.object({ t: z.literal('leave') }).strict(),
  z.object({ t: z.literal('capture'), capture: callCaptureSchema }).strict(),
  z.object({ t: z.literal('signal'), to: deviceIdSchema, ...signalShape }).strict(),
  /** Asks the host for short-lived TURN credentials, when the host offers its TURN server to the project's call. */
  z.object({ t: z.literal('turn') }).strict(),
  /** The agent seam: this device publishes one attributed audio stream for one utterance of its own person's agent. */
  z.object({ t: z.literal('utterance'), utteranceId: utteranceIdSchema, agent: agentRefSchema, state: z.enum(['start', 'end']) }).strict(),
  /** The roster again (a member that just connected, or that thinks it missed one). */
  z.object({ t: z.literal('roster') }).strict(),
]);
export type CallUp = z.infer<typeof callUpSchema>;

export const CALL_LEFT_REASONS = ['left', 'disconnected', 'access-removed', 'host-lost', 'replaced'] as const;
export type CallLeftReason = (typeof CALL_LEFT_REASONS)[number];

/** The host's engine to a member's (a message on the `call` channel). */
export const callDownSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('roster'), participants: z.array(callParticipantSchema).max(CALL_LIMITS.participants), choices: callChoicesSchema, choicesBy: callChoicesBySchema }).strict(),
  z.object({ t: z.literal('signal'), from: deviceIdSchema, ...signalShape }).strict(),
  z.object({ t: z.literal('left'), deviceId: deviceIdSchema, reason: z.enum(CALL_LEFT_REASONS) }).strict(),
  z.object({ t: z.literal('utterance'), from: deviceIdSchema, utteranceId: utteranceIdSchema, agent: agentRefSchema, state: z.enum(['start', 'end']) }).strict(),
]);
export type CallDown = z.infer<typeof callDownSchema>;

export const turnOfferSchema = z.object({
  urls: z.array(z.string().max(CALL_LIMITS.urlChars)).min(1).max(CALL_LIMITS.servers),
  username: words(200),
  credential: words(200),
  /** When the credential stops working (ms since the epoch, the issuer's clock). */
  expiresAt: time,
}).strict();
export type TurnOffer = z.infer<typeof turnOfferSchema>;

export const CALL_CODES = [
  'no-identity', 'not-open', 'not-joined', 'not-connected', 'not-allowed', 'not-in-call', 'full', 'screen-busy', 'recording-off',
  'turn-not-offered', 'invalid', 'limit', 'failed',
] as const;
export type CallCode = (typeof CALL_CODES)[number];

export const callAnswerSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), turn: turnOfferSchema.optional() }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(CALL_CODES), message: words(300) }).strict(),
]);
export type CallAnswer = z.infer<typeof callAnswerSchema>;

// ---------------------------------------------------------------- what the page reads

export const iceServerSchema = z.object({
  urls: z.array(z.string().max(CALL_LIMITS.urlChars)).min(1).max(CALL_LIMITS.servers),
  username: words(200).optional(),
  credential: words(200).optional(),
}).strict();
export type IceServerView = z.infer<typeof iceServerSchema>;

export const callViewSchema = z.object({
  projectId: pid,
  role: z.enum(['host', 'replica']),
  self: deviceIdSchema,
  selfPerson: personIdSchema,
  /** Whether this device asked to be in the call and has not left (the engine joins again by itself after a reconnect). */
  wanted: z.boolean(),
  /** Whether the host has this device in the call now. */
  joined: z.boolean(),
  /** The link to the host for the call: this device hosts, connected, reconnecting, or not connected at all. */
  link: z.enum(['host', 'connected', 'reconnecting', 'offline']),
  /** The last refusal of a join, in words, until the next join. */
  refusal: z.object({ code: z.enum(CALL_CODES), message: words(300) }).strict().nullable(),
  participants: z.array(callParticipantSchema).max(CALL_LIMITS.participants),
  choices: callChoicesSchema,
  choicesBy: callChoicesBySchema,
  /** Where TURN credentials come from for this device: the project's host, this device's own server, or nowhere. */
  turn: z.enum(['project', 'own', 'none']),
  stun: z.number().int().min(0).max(CALL_LIMITS.servers),
  limits: z.object({ participants: z.number().int(), screens: z.number().int() }).strict(),
}).strict();
export type CallView = z.infer<typeof callViewSchema>;

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

const callRefusal = z.object({ ok: z.literal(false), code: z.enum(CALL_CODES), message: words(300) }).strict();
const callResult = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), callRefusal]);
const urlList = z.array(z.string().max(CALL_LIMITS.urlChars)).max(CALL_LIMITS.servers);

export const CALL_OPS = {
  /**
   * This device's STUN and TURN settings, from the service (the TURN secret read from the app's secret store on this
   * device; the engine keeps it in memory only and never writes, logs or sends it). `offer`: a host issues short-lived
   * credentials from it to members who hold the call scope.
   */
  'call.configure': {
    body: z.object({
      stun: urlList,
      turn: z.object({ urls: urlList.min(1), secret: z.string().min(16).max(512), ttlSeconds: z.number().int().min(CALL_LIMITS.turnTtlMin).max(CALL_LIMITS.turnTtlMax) }).strict().nullable(),
      offer: z.boolean(),
    }).strict(),
    result: callResult({ turn: z.boolean() }),
  },
  'call.view': { body: z.object({ projectId: pid }).strict(), result: callResult({ view: callViewSchema }) },
  'call.join': { body: z.object({ projectId: pid, capture: callCaptureSchema }).strict(), result: callResult({ view: callViewSchema }) },
  'call.leave': { body: z.object({ projectId: pid }).strict(), result: callResult({ view: callViewSchema }) },
  'call.capture': { body: z.object({ projectId: pid, capture: callCaptureSchema }).strict(), result: callResult({ view: callViewSchema }) },
  'call.signal': { body: z.object({ projectId: pid, to: deviceIdSchema, ...signalShape }).strict(), result: callResult({}) },
  /** The ICE servers for this device's peer connections now: the STUN list, and TURN credentials that expire. */
  'call.ice': { body: z.object({ projectId: pid }).strict(), result: callResult({ iceServers: z.array(iceServerSchema).max(CALL_LIMITS.servers + 1), expiresAt: time.nullable(), turn: z.enum(['project', 'own', 'none']) }) },
  /** The agent seam (no route, no page control): announce one attributed agent audio stream for one utterance. */
  'call.utterance': { body: z.object({ projectId: pid, utteranceId: utteranceIdSchema, agent: agentRefSchema, state: z.enum(['start', 'end']) }).strict(), result: callResult({}) },
} as const;
export type CallOp = keyof typeof CALL_OPS;
export const CALL_OP_NAMES = Object.keys(CALL_OPS) as CallOp[];
export const CALL_OP_DEADLINE_MS: Readonly<Record<CallOp, number>> = {
  'call.configure': 5_000, 'call.view': 5_000, 'call.join': 10_000, 'call.leave': 10_000, 'call.capture': 10_000, 'call.signal': 10_000, 'call.ice': 10_000, 'call.utterance': 10_000,
};

// ---------------------------------------------------------------- the engine's events (spread into shared/collab/ipc.ts)

const signalEventShape = { sid: signalSessionSchema, type: z.enum(SIGNAL_KINDS), sdp: z.string().max(CALL_LIMITS.sdpChars).nullable(), candidate: iceCandidateSchema.nullable() };
export const CALL_EVENTS = [
  /** The roster, the choices or this device's link changed: read call.view again. Coalesced. */
  z.object({ kind: z.literal('event'), event: z.literal('call-change'), projectId: pid }).strict(),
  /** A signal for this device's page, from another participant (the host vouches for `from`). Sent at once. */
  z.object({ kind: z.literal('event'), event: z.literal('call-signal'), projectId: pid, from: deviceIdSchema, ...signalEventShape }).strict(),
  /** A participant left (this device too, when the host let it go), and why. */
  z.object({ kind: z.literal('event'), event: z.literal('call-left'), projectId: pid, deviceId: deviceIdSchema, reason: z.enum(CALL_LEFT_REASONS) }).strict(),
  /** An agent's utterance stream starts or ends, once per utterance id and state. */
  z.object({ kind: z.literal('event'), event: z.literal('call-utterance'), projectId: pid, from: deviceIdSchema, utteranceId: utteranceIdSchema, agent: agentRefSchema, state: z.enum(['start', 'end']) }).strict(),
] as const;

// ---------------------------------------------------------------- the service's routes

export const CALL_BODY_MAX = 96 * 1024;
export const pageIdSchema = z.string().regex(/^pg_[0-9a-f]{32}$/);
export const callRouteBodies = {
  join: z.object({ capture: callCaptureSchema }).strict(),
  leave: z.object({ page: pageIdSchema }).strict(),
  capture: z.object({ page: pageIdSchema, capture: callCaptureSchema }).strict(),
  signal: z.object({ page: pageIdSchema, to: deviceIdSchema, ...signalShape }).strict(),
  ice: z.object({}).strict(),
  choices: z.object({ captions: z.boolean().optional(), transcript: z.boolean().optional(), recording: z.boolean().optional(), mediaToAgents: z.boolean().optional(), requestKey: requestKey.optional() }).strict(),
  settings: z.object({
    stunUrls: urlList, turnUrls: urlList, ttlSeconds: z.number().int().min(CALL_LIMITS.turnTtlMin).max(CALL_LIMITS.turnTtlMax), offerToMembers: z.boolean(),
  }).strict(),
  secret: z.object({ secret: z.string().min(16).max(512).nullable() }).strict(),
};

/** An ICE server URL: stun:, stuns:, turn: or turns:, a host and an optional port and transport, nothing else. */
export const ICE_URL_RE = /^(stuns?|turns?):(\[[0-9A-Fa-f:.]{2,45}\]|[A-Za-z0-9.-]{1,253})(:\d{1,5})?(\?transport=(udp|tcp))?$/;
export const iceUrlProblem = (url: string, want: 'stun' | 'turn'): string | null => {
  if (!ICE_URL_RE.test(url) || url.length > CALL_LIMITS.urlChars) return `${url.slice(0, 60)} is not a ${want.toUpperCase()} address (${want}:host:port).`;
  if (!url.startsWith(want)) return `${url.slice(0, 60)} is not a ${want.toUpperCase()} address; it starts with ${want}: or ${want}s:.`;
  const port = /:(\d{1,5})(\?|$)/.exec(url.replace(/^[a-z]+:/, ''))?.[1];
  if (port && (Number(port) < 1 || Number(port) > 65535)) return `${url.slice(0, 60)} names a port outside 1 to 65535.`;
  return null;
};

export const callSettingsViewSchema = z.object({
  stunUrls: urlList, turnUrls: urlList, ttlSeconds: z.number().int(), offerToMembers: z.boolean(),
  secret: z.enum(['set', 'not set', 'checking', 'unreadable']),
  note: words(300).nullable(),
}).strict();
export type CallSettingsView = z.infer<typeof callSettingsViewSchema>;

/** What the events route answers: events after the page's cursor, and whether the page must read the view again. */
export const callEventEntrySchema = z.discriminatedUnion('event', [
  z.object({ seq: time, event: z.literal('call-change') }).strict(),
  z.object({ seq: time, event: z.literal('call-signal'), from: deviceIdSchema, ...signalEventShape }).strict(),
  z.object({ seq: time, event: z.literal('call-left'), deviceId: deviceIdSchema, reason: z.enum(CALL_LEFT_REASONS) }).strict(),
  z.object({ seq: time, event: z.literal('call-utterance'), from: deviceIdSchema, utteranceId: utteranceIdSchema, agent: agentRefSchema, state: z.enum(['start', 'end']) }).strict(),
]);
export type CallEventEntry = z.infer<typeof callEventEntrySchema>;
export interface CallEventsAnswer { events: CallEventEntry[]; next: number; resync: boolean; replaced: boolean }
export interface CallJoinAnswer { page: string; view: CallView }
export interface CallIceAnswer { iceServers: IceServerView[]; expiresAt: number | null; turn: 'project' | 'own' | 'none' }
export interface CallChoicesAnswer { commandKey: string; durability: (typeof DURABILITY_STATES)[number]; code: string | null }

// ---------------------------------------------------------------- agents in a call (the seam's pure parts)

/**
 * Who a spoken or typed agent name means, told apart by owner: every offered agent whose label matches (letters and digits,
 * case ignored). One match is `addressed`; several (two people each with an "Orion") are `ambiguous`, each with its owner's
 * label, and nothing is routed until the speaker says whose; none is `unknown`.
 */
export function addressAgent(name: string, offers: ReadonlyArray<{ ref: AgentRef; label: string; ownerLabel: string; withdrawn?: boolean }>, ownerHint?: string | null):
  | { kind: 'addressed'; ref: AgentRef; label: string; ownerLabel: string }
  | { kind: 'ambiguous'; candidates: Array<{ ref: AgentRef; label: string; ownerLabel: string }> }
  | { kind: 'unknown' } {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const want = norm(name);
  if (!want) return { kind: 'unknown' };
  let matches = offers.filter((o) => !o.withdrawn && norm(o.label) === want).map((o) => ({ ref: o.ref, label: o.label, ownerLabel: o.ownerLabel }));
  if (ownerHint && matches.length > 1) {
    const hint = norm(ownerHint);
    const narrowed = matches.filter((m) => norm(m.ownerLabel) === hint || m.ref.personId === ownerHint);
    if (narrowed.length) matches = narrowed;
  }
  if (matches.length === 1) return { kind: 'addressed', ...matches[0]! };
  if (matches.length > 1) return { kind: 'ambiguous', candidates: matches };
  return { kind: 'unknown' };
}

/**
 * Whether a sound may wake a private assistant (the app's own Voice feature, or any person's assistant): never for room
 * audio. Ambient talk in a call and an agent's playback in a call are room audio; only the person's own private voice
 * conversation, outside any call, reaches their assistant. The call code never hands audio to the Voice feature (tested by
 * its imports), and this is the rule a later voice-request package must keep.
 */
export const mayWakePrivateAssistant = (source: { kind: 'room-ambient' | 'room-agent-playback' | 'private-voice' }): boolean => source.kind === 'private-voice';

export type { DeviceId, PersonId };
