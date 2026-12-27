import type { SpeechEngineId, TalkBrainRuntime, VoicePath, VoiceSpeechServerView, VoiceTalkSettings } from './voice.js';
import type { VoiceCardInfo } from './voice-setup.js';
import type { RuntimeModel } from './unified.js';

/**
 * What the Voice talk module's settings routes answer (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package I), read by
 * Settings › Remote and voice. Every sentence in here is written for the owner: what is ready, and what to do when
 * something is not. No key, token or secret is ever part of these answers.
 */

/** A runtime the talk settings know, and whether this build can make it a call's brain. */
export interface TalkBrainChoice {
  id: TalkBrainRuntime;
  /** The runtime's name as the app shows it ("Codex"). */
  name: string;
  /** False until a brain is built for it: listed as "not yet", never selectable, and refused when chosen. */
  available: boolean;
}

/** GET and PATCH /api/voice/talk/settings. */
export interface VoiceTalkView {
  path: VoicePath;
  talk: VoiceTalkSettings;
  /** This request came through the remote door: program and model paths are shown, never changed. */
  viaDoor: boolean;
  brains: TalkBrainChoice[];
  /** The speech engines that may be chosen. ElevenLabs is not one of them yet (the owner dropped it for now). */
  engines: SpeechEngineId[];
  /** Detected discrete graphics cards on this PC, for the card picker (never a typed device field). */
  cards?: VoiceCardInfo[];
  /** The card Lattice Aspect picks automatically by its card rule (most free memory not driving a display). */
  recommendedCard?: string;
  /** A speech server started by Lattice Aspect that is currently loaded (running or kept warm after a call). */
  speechServer?: VoiceSpeechServerView;
}

/**
 * GET /api/voice/talk/models?runtime=: every model the runtime's CLI itself lists, for the brain's model picker (2026-11-17,
 * the owner: "Make sure every model is available"). Asked of the CLI the way a call starts it (server/voice/talk/brain/registry.ts,
 * kept a minute), with no row left out: no list in the app, no version pinned.
 */
export interface TalkModelsView {
  runtime: TalkBrainRuntime;
  /** Each row as the CLI lists it: its id (what is saved and passed to the runtime), its display name, and the efforts it
   * takes when the CLI says (empty: it names none). */
  models: RuntimeModel[];
  /** Why there is no list, in plain words; null when there is one. The picker then keeps what is saved and offers Try again. */
  problem: string | null;
}

/** One server of Local models' list as the local brain's picker shows it (2026-11-23), read on this PC only. */
export interface TalkLocalEndpoint {
  /** Its id in Local models' list: what `talk.brain.endpoint` saves. */
  id: string;
  label: string;
  /** 127.0.0.1:<port>. */
  host: string;
  /** It answered its model list just now. */
  running: boolean;
  /** The models it serves (the first is the one used when none is chosen). */
  models: string[];
  /** The window it serves, in tokens, and whose figure that is; absent when it said none. */
  window?: { tokens: number; source: 'owner' | 'server' | 'model list' | 'launch settings' };
  /** Why it cannot be used now, in plain words (not running, asks for a key, no window). */
  problem?: string;
}

/** GET /api/voice/talk/endpoints: the servers the local brain may use, for its picker. Starts nothing. */
export interface TalkEndpointsView {
  endpoints: TalkLocalEndpoint[];
  /** The Local models module is on, so the page can offer its one-press setup. */
  localModels: boolean;
}

export type TalkCheckPartId = 'ears' | 'brain' | 'speech';

/** One part of the talk path as the check found it. */
export interface TalkCheckPart {
  id: TalkCheckPartId;
  /** "Hearing", "The brain", "The voice". */
  title: string;
  ready: boolean;
  /** Plain sentences: what is in place, and for what is not, what to do. Never empty. */
  lines: string[];
}

/** GET /api/voice/talk/check: each part's readiness. Starts nothing and loads no model. */
export interface TalkCheck {
  /** Every part is ready: a call on the talk path can start. */
  ready: boolean;
  checkedAt: string;
  parts: TalkCheckPart[];
  /** Every runtime the settings know, with what is missing for it on this PC (empty when it can start). */
  brains: Array<TalkBrainChoice & { missing: string[] }>;
}

/** One voice the configured speech engine offers. */
export interface TalkVoice {
  /** What the engine is asked for. */
  id: string;
  name: string;
  /** The engine's own voice, or one the owner made or added. */
  source: 'engine' | 'library' | 'owner';
  description?: string;
}

/** GET /api/voice/talk/voices: the configured engine's voices, for the picker. */
export interface TalkVoicesView {
  engine: SpeechEngineId;
  /** The voice a call asks for now: the voice file's name for speech.cpp ("none" lets the model pick), the chosen voice
   * for a speech server ("" for its own default). */
  chosen: string;
  voices: TalkVoice[];
  /** Why the voices could not be listed, in plain words; null when they were. */
  problem: string | null;
}
