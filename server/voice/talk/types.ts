import type { ResolvedBinary } from '../../providers/common.js';
import type { Backend, OwnedProcessIdentity, RuntimeModel } from '../../../shared/unified.js';
import type { SpeechEngineId, TalkBrainSettings } from '../../../shared/voice.js';
import type { LocalEndpointConfig } from '../../local/endpoints.js';

/**
 * Voice talk's contracts (2026-11-17; qa/voice-proof/BUILD-PLAN.md, "Shape"): the brain that answers a call and the
 * speech engine that gives it a voice. The call itself stays the GPT-Live path's (call.ts): what was said, what was asked,
 * what Agentic OS did and what waits for the owner's confirmation. A brain never acts on the app by itself: every tool
 * it calls goes to call.tool(), which checks it, runs it or turns it into a pending confirmation, exactly as for GPT-Live.
 *
 * What every implementation guarantees:
 * - It owns what it starts. A process is started by the service, under its runtime jobs (server/voice/live-worker.ts
 *   is the pattern), never detached or through a shell, and its identity (pid, start time, executable) is kept so
 *   recovery after a crash ends exactly that process. It is stopped by that identity, never by a bare PID or an image name
 *   (AGENTS.md rule 5).
 * - stop() ends what it started and is safe to call twice, before start() and after the process ended on its own.
 * - No key, token or sign-in ever appears in a log line, an error message, a thrown error, a returned string or anything
 *   sent to the page. Errors say what went wrong in plain words with the secret left out.
 * - It reaches nothing but its own runtime or provider: a local speech server on a loopback address, the cloud provider's
 *   own host, the runtime's own CLI.
 */

// ---------------------------------------------------------------- the brain

/**
 * One tool a brain may call: the voice action catalog's own name, description and JSON-Schema parameters
 * (server/voice/actions.ts), plus confirm_pending and cancel_pending. brain/tools.ts makes the list.
 */
export interface BrainTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments, as the catalog has it (an object schema). */
  parameters: Record<string, unknown>;
}

export interface BrainStartOptions {
  /** The brain's instructions for the whole call (brain/system.ts). */
  system: string;
  tools: BrainTool[];
  /**
   * Answers one tool call: the call's tool() with its checks. The brain hands over the arguments as it parsed them and
   * gives back the string it is returned, unchanged, as the tool's result. It never runs a tool any other way.
   */
  call(name: string, args: unknown): Promise<string>;
  /** The runtime's model id; the runtime's default when left out. */
  model?: string;
  /** The runtime's own effort word; the runtime's default when left out. */
  effort?: string;
}

/**
 * What the runtime itself reported it runs with (2026-11-17, the owner: the voice could not say what model it was): Codex's
 * thread/start answer (and a later model/rerouted), Claude Code's context reading at the start and each turn's init
 * message. Only what was reported; nothing configured is copied in.
 */
export interface BrainReported {
  model?: string;
  effort?: string;
}

export interface BrainAskHandlers {
  /** Each piece of the reply's text as it streams (the delivery line included; the mouth takes it off). */
  text(delta: string): void;
  /** A tool call has begun (its name), so the call can say "one sec" while it runs. */
  tool(name: string): void;
  /** A line for the call's activity about this turn, in plain words (the local brain: a model that wrote a tool call as
   * text, or answered as if it had acted without calling a tool). Never a secret. */
  note?(text: string, outcome?: 'done' | 'refused' | 'failed'): void;
  /** A tool call of this turn that the brain answered itself without handing it to call() (not one of its tools, arguments
   * that were not a JSON object): nothing was done. The claim check (claim-check.ts) counts it as the turn's last result. */
  declined?(name: string): void;
}

export interface BrainAnswer {
  /** The whole reply's text, as streamed. */
  text: string;
  /** The turn's last reply, when the brain keeps its steps apart (the local brain: its last step's words); the claim check
   * judges it. Left out, the check judges what was streamed after the turn's last tool call. */
  reply?: string;
  /** The brain ended the turn in its own plain words (the local brain: a tool call written as text twice, too many tool calls
   * in a row), so the claim check adds nothing to it. */
  settled?: boolean;
}

/**
 * A warm agent that answers a call's requests, one at a time, with streamed text and tool calls. One brain per call:
 * start() once (the process starts and is ready), ask() for each request, stop() when the call ends.
 */
export interface VoiceBrain {
  start(o: BrainStartOptions): Promise<void>;
  /**
   * One request, in the owner's words. Resolves when the reply is complete; an aborted signal cuts the turn short (the
   * owner spoke over it, or the call ended) and resolves at once with what was streamed so far, never rejecting for that
   * alone. Nothing the turn writes after that is handed to `on`, and a tool call it makes after that is declined by the
   * brain and never handed to call(); one already handed over is answered with the app's result (FIX2: Codex and Claude
   * alike).
   */
  ask(text: string, on: BrainAskHandlers, signal: AbortSignal): Promise<BrainAnswer>;
  stop(): Promise<void>;
  /** The brain's process, once started (none for one that runs in the service's own process). */
  readonly identity?: OwnedProcessIdentity;
  /** The brain ended without being asked: the call cannot continue on it. */
  onExit?: (reason: string) => void;
  /** Facts about what the brain started with that the owner should see in the call's activity (plain sentences, no secrets). */
  readonly notices?: readonly string[];
  /** What the runtime reported it runs with, once started (and as it changes); empty where it reported nothing. */
  readonly reported?: BrainReported;
  /** The claim check's spoken correction of the turn that just ended (claim-check.ts), for a brain that keeps the call's
   * history itself (the local brain); a CLI brain's session is its runtime's own and is not told. */
  corrected?(piece: string): void;
  /** Shows the brain another list from its next request on (brain/tool-structure.ts, candidates A and B; off by default):
   * only names it was started with. A brain without it keeps the list it was started with. */
  retool?(tools: readonly BrainTool[]): void;
}

/**
 * What a brain is made for (2026-11-23, the local brain): the call's brain settings and, for a brain that talks to a model
 * server on this PC, the app's own Local models list as it is now (configured endpoints and the live ones of launch
 * profiles). The CLI brains read neither.
 */
export interface BrainContext {
  settings?: TalkBrainSettings;
  localEndpoints?: () => readonly LocalEndpointConfig[];
}

/** What locate() found missing; `needs` names the one thing the page can offer to fix in one press. */
export interface BrainLocated {
  missing: string[];
  /** 'local-server': the local brain has no running Local models server it can use (the page offers Local models). */
  needs?: 'local-server';
}

/** A runtime that can be a call's brain (brain/registry.ts lists them). */
export interface BrainRuntime {
  id: Backend;
  /**
   * What is missing on this PC for a brain of this runtime, in plain words (empty when it can start). Never a secret's
   * path. `find` answers a program's name or path (the registry passes one that never runs a PATH lookup on the service's
   * thread); left out, the runtime looks for itself. It never waits: a runtime that must ask a server answers from its
   * last reading.
   */
  locate(env: NodeJS.ProcessEnv, find?: (name: string) => ResolvedBinary | undefined, c?: BrainContext): BrainLocated;
  /** The same after a fresh reading, for a check or a start (a runtime that reads a server; the CLIs need none). */
  locateAsync?(env: NodeJS.ProcessEnv, c?: BrainContext): Promise<BrainLocated>;
  create(c?: BrainContext): VoiceBrain;
  /**
   * Every model this runtime lists for the person's own sign-in, for the settings' model picker (2026-12-25): asked of the
   * CLI with the launch a call uses, no request sent, and the process ended. Left out by the local brain, whose models are
   * its server's.
   */
  models?(): Promise<RuntimeModel[]>;
}

// ---------------------------------------------------------------- the voice

/** A voice an engine can speak in. */
export interface SpeechVoice {
  /** What the engine is asked for: a file path's name for speech.cpp, a voice name, an ElevenLabs voice id. */
  id: string;
  /** What the owner sees. */
  name: string;
  engine: SpeechEngineId;
  /** Where it came from: the engine's own, a provider's library, a voice the owner made or added. */
  source: 'engine' | 'library' | 'owner';
  description?: string;
}

export interface SpeechRequest {
  /** The words to say, with the delivery line already taken off. */
  text: string;
  /** How to say it, in the brain's words ("warm and amused"); each engine applies it as its `cues` says, or not at all. */
  delivery?: string;
  voice: string;
  /** For engines whose voice drifts with the seed (speech.cpp): the same seed keeps the same speaker. */
  seed?: number;
}

export interface SpeechResult {
  /** Samples sent through chunk(), at `rate`. */
  samples: number;
  rate: number;
  /** The signal ended it before the engine had finished. */
  aborted: boolean;
  /** Words that fell back to letter-by-letter spelling in this piece (in-memory call diagnostics only, V10). */
  spelled?: string[];
}

/** Each piece of speech as it is made: 16-bit little-endian mono PCM, and its sample rate. */
export type SpeechChunk = (pcm: Buffer, rate: number) => void;

/**
 * Something that turns text into speech: speech.cpp, a local OpenAI-compatible server, ElevenLabs. A local engine's
 * server is started and kept warm by speech/host.ts, not by the engine; the engine only speaks to it.
 */
export interface SpeechEngine {
  readonly id: SpeechEngineId;
  /** How a delivery reaches the voice: 'inline' as a bracketed cue before the text (speech.cpp's Drama 3), 'tags' as the
   * provider's audio tags (ElevenLabs v3), 'instructions' in the request's `delivery`, which the engine adds to its
   * plain-words instruction with the text left plain (speech.cpp with a built-in speaker and "How to speak", 2026-11-18),
   * 'none' when it is shown to the owner but not applied. */
  readonly cues: 'inline' | 'tags' | 'instructions' | 'none';
  /** Null when it can speak now; otherwise why not, in plain words. */
  health(): Promise<string | null>;
  voices(): Promise<SpeechVoice[]>;
  /** Adds a voice the engine can then speak in (ElevenLabs: one from its library, by id). */
  addVoice?(ref: string): Promise<SpeechVoice>;
  /** The expanded text the engine will actually speak, when it differs from the raw input (used by SpeechGuard to size duration). */
  spokenText?(text: string): string;
  /** Playback speed multiplier (default 1; < 1 slows speech so SpeechGuard scales its duration ceiling accordingly). */
  readonly speechSpeed?: number;
  /** True when synthesis is deterministic across seeds (SpeechGuard skips pointless duplicate retries). */
  readonly deterministic?: boolean;
  /** Plain startup notices reported once into the call's activity when the engine starts (e.g. unwritable lexicon cache fallback, R3). */
  readonly notices?: readonly string[];
  /** Releases any in-process model state when a call ends (honoring keepWarmMinutes: 0 = immediate, > 0 = timed unload). */
  close?(keepWarmMinutes?: number): void;
  /**
   * Says one piece, streaming it through chunk() as it is made. An aborted signal stops it at once and resolves with
   * aborted: true; nothing is sent through chunk() after that.
   */
  speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult>;
}
