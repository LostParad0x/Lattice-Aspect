import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v3';
import { writeJsonAtomic } from '../store.js';
import { AUDIOCPP_CONTEXT, AUDIOCPP_EXPERT_CACHE, DEFAULT_VOICE_SETTINGS, KOKORO_SPEED, LIVE_VOICES, SPEECH_ENGINES, SPEECHCPP_MAX_INSTRUCTIONS, SPEECHCPP_TEMPERATURE, TALK_BRAIN_DEFAULTS, TALK_BRAIN_RUNTIMES, TALK_END_SILENCE, TALK_PIECES, VOICE_PATHS, type VoiceSettings, type VoiceTalkSettings } from '../../shared/voice.js';

/**
 * Voice settings (2026-11-02): data/voice/settings.json, apart from workspace.json so they are never part of an export
 * and never hold a secret. A new installation has none: voice off. Fields from the API-funded voice it replaced (live
 * calls, planner model, monthly dollars) are ignored when read and dropped on the next write.
 *
 * Version 3 (2026-11-17) adds Voice talk: `path` (which way a call is held, GPT-Live by default) and `talk` (the brain,
 * the speech engine, the ears' model folders, how long a speech server stays warm). Nothing else changed meaning. Every
 * version is read field by field, so a version 2 file loads as it did with the talk settings at their defaults, and a
 * build from before version 3 reads a version 3 file the same way, leaving out what it does not know.
 *
 * Still version 3 (2026-11-18): speech.cpp's delivery settings (`cues`, `temperature`, `pieces`) and the request options
 * for a model with built-in speakers (`speaker`, `language`, `instructions`, for Qwen3-TTS) were added inside
 * `talk.speech.speechcpp`. Their defaults are what the app did before (cues on, no temperature sent, sentence by
 * sentence, no speaker, language or instructions sent), so a file without them means what it meant, and an older build
 * reading them leaves them out. One exception, at the owner's word: `talk.ears.endSilenceMs`, the wait after he stops
 * speaking, was 350 ms fixed and is now a setting whose default is 800 ms, so a file without it waits 800 ms.
 *
 * Still version 3 (2026-11-23): `talk.brain.runtime` may be 'local' (a model on this PC through a Local models server) and
 * `talk.brain.endpoint` names that server ('' by default). A build from before reads 'local' as a runtime it does not know
 * and falls back to the default brain, field by field as above, and leaves `endpoint` out.
 *
 * Still version 3 (2026-11-23, audio.cpp): `talk.speech.engine` may be 'audiocpp' and `talk.speech.audiocpp` holds its
 * folder, package, voice reference and memory options (the measured ones by default). The default engine stays speech.cpp.
 * A build from before reads 'audiocpp' as an engine it does not know and keeps speech.cpp, and leaves `audiocpp` out.
 */
export const SETTINGS_VERSION = 3;

export const limitsSchema = z.object({
  maxCallMinutes: z.number().int().min(1).max(120),
  dailyMinutes: z.number().int().min(1).max(600),
  inactivityMinutes: z.number().int().min(1).max(30),
}).strict();

/** Hermes only on this PC: a loopback api-server and a plain profile name (rule 6 keeps everything else off). */
export const hermesSchema = z.object({
  url: z.string().regex(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/, 'Hermes must be on this PC: http://127.0.0.1:<port>'),
  profile: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/i, 'A Hermes profile name: letters, digits, - and _'),
}).strict();

export const settingsPatchSchema = z.object({
  enabled: z.boolean(),
  voice: z.enum(LIVE_VOICES),
  spokenConfirm: z.boolean(),
  remoteDevices: z.boolean(),
  limits: limitsSchema.partial(),
  hermes: hermesSchema.partial(),
}).partial().strict();

export type VoiceSettingsPatch = z.infer<typeof settingsPatchSchema>;

// ---------------------------------------------------------------- Voice talk (version 3)

/** A local speech server: on this PC only, http on a loopback address and a port (rule 6). */
const loopbackUrl = (what: string) => z.string().max(40).regex(/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})$/, `${what} must be on this PC: http://127.0.0.1:<port>`)
  .refine((u) => { const port = Number(/:(\d+)$/.exec(u)?.[1]); return port >= 1 && port <= 65535; }, `${what} needs a port from 1 to 65535`);
const orEmpty = <T extends z.ZodTypeAny>(schema: T) => z.union([z.literal(''), schema]);
/** An absolute path on this PC's own drives: no network share, no ".." step, nothing Windows does not allow in a path. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what a path may not hold
const localPath = (what: string) => z.string().max(400).regex(/^[A-Za-z]:[\\/][^<>:"|?*\u0000-\u001f]*$/, `${what} must be a full path on this PC, such as C:\\Models\\...`)
  .refine((p) => !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p), `${what} may not step up with ".."`);
/** A program the app starts itself: an .exe, never a script run through a shell. */
const program = (what: string) => localPath(what).refine((p) => /\.exe$/i.test(p), `${what} must be an .exe file`);
const modelId = z.string().max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:/[\]-]*$/, 'A model id: letters, digits and . _ : / - [ ]');

export const talkBrainSchema = z.object({
  runtime: z.enum(TALK_BRAIN_RUNTIMES),
  model: orEmpty(modelId),
  effort: z.string().regex(/^[a-z]{0,16}$/, "The runtime's effort word, in lower case"),
  // the local brain's server, by its id in Local models' list (LOCAL_ENDPOINT_ID's shape; "profile-" ids are longer)
  endpoint: z.string().regex(/^(?:[a-z0-9][a-z0-9-]{0,63})?$/, "A Local models server's id: lower-case letters, digits and dashes"),
}).strict();

export const speechCppSchema = z.object({
  url: loopbackUrl('speech.cpp'),
  program: orEmpty(program('speech.exe')),
  model: orEmpty(localPath('The speech model')),
  voiceFile: orEmpty(localPath('The voice file')),
  device: z.string().regex(/^[A-Za-z0-9 _:.()/+,-]{0,120}$/, "The graphics card's name, or speech.cpp's device name such as Vulkan2"),
  speaker: z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,39})?$/, "A speaker's name, such as sohee: letters, digits and _ . -"),
  language: z.string().regex(/^(?:[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?|auto)?$/, 'A language code, such as en'),
  // eslint-disable-next-line no-control-regex -- one line of plain words: no control characters
  instructions: z.string().max(SPEECHCPP_MAX_INSTRUCTIONS, `How to speak: at most ${SPEECHCPP_MAX_INSTRUCTIONS} characters`).regex(/^[^\u0000-\u001f\u007f]*$/, 'How to speak: one line of plain words'),
  cues: z.boolean(),
  temperature: z.number().refine((t) => t === 0 || (t >= SPEECHCPP_TEMPERATURE.min && t <= SPEECHCPP_TEMPERATURE.max), `Variation from ${SPEECHCPP_TEMPERATURE.min} to ${SPEECHCPP_TEMPERATURE.max}, or 0 for speech.cpp's own`),
  pieces: z.enum(TALK_PIECES),
}).strict();

/** audio.cpp's settings: three paths on this PC (changed on the PC only) and the memory options as a fixed allow-list. */
const literals = <T extends number>(values: readonly T[], what: string) => z.number().refine((n): n is T => (values as readonly number[]).includes(n), `${what}: one of ${values.join(', ')}`) as unknown as z.ZodType<T>;
export const audioCppSchema = z.object({
  folder: orEmpty(localPath('The audio.cpp program folder')),
  model: orEmpty(localPath('The audio.cpp Drama 3 package').refine((p) => /\.gguf$/i.test(p), 'The audio.cpp Drama 3 package must be a .gguf file')),
  voiceRef: orEmpty(localPath('The voice reference').refine((p) => /\.wav$/i.test(p), 'The voice reference must be a .wav file, with its transcript in a .txt of the same name beside it')),
  diskExperts: z.boolean(),
  expertCache: literals(AUDIOCPP_EXPERT_CACHE, 'The expert cache'),
  contextLength: literals(AUDIOCPP_CONTEXT, 'The context length'),
}).strict();

export const kokoroSchema = z.object({
  folder: orEmpty(localPath('The Kokoro-82M model folder')),
  speaker: z.string().regex(/^[a-z0-9_]{1,40}$/, 'A Kokoro speaker id, such as af_heart'),
  speed: z.number().min(KOKORO_SPEED.min, `Speech speed: at least ${KOKORO_SPEED.min}`).max(KOKORO_SPEED.max, `Speech speed: at most ${KOKORO_SPEED.max}`),
}).strict();

export const openAiCompatibleSchema = z.object({
  url: orEmpty(loopbackUrl('The speech server')),
  model: orEmpty(modelId),
  voice: z.string().max(80).regex(/^(?:[A-Za-z0-9][A-Za-z0-9 ._:-]*)?$/, 'A voice name: letters, digits, spaces and . _ : -'),
  sampleRate: z.number().int().refine((r) => r === 0 || (r >= 8000 && r <= 192000), 'A sample rate from 8000 to 192000, or 0 to read it from a WAVE header'),
}).strict();

export const elevenLabsSchema = z.object({
  model: z.string().regex(/^[a-z0-9][a-z0-9_]{0,63}$/, "An ElevenLabs model id, such as eleven_flash_v2_5"),
  voice: z.string().regex(/^[A-Za-z0-9]{0,64}$/, 'An ElevenLabs voice id: letters and digits'),
}).strict();

export const talkEarsSchema = z.object({
  vadFolder: orEmpty(localPath('The voice-activity model folder')),
  asrFolder: orEmpty(localPath('The speech-recognition model folder')),
  endSilenceMs: z.number().int().min(TALK_END_SILENCE.min, `The wait after you stop speaking: at least ${TALK_END_SILENCE.min} ms`).max(TALK_END_SILENCE.max, `The wait after you stop speaking: at most ${TALK_END_SILENCE.max} ms`),
}).strict();

export const keepWarmSchema = z.number().int().min(0).max(120);

/** What the Voice talk module's settings route takes: any part of `path` and `talk`. */
export const talkPatchSchema = z.object({
  path: z.enum(VOICE_PATHS),
  brain: talkBrainSchema.partial(),
  speech: z.object({
    engine: z.enum(SPEECH_ENGINES),
    speechcpp: speechCppSchema.partial(),
    audiocpp: audioCppSchema.partial(),
    kokoro: kokoroSchema.partial(),
    openaiCompatible: openAiCompatibleSchema.partial(),
    elevenlabs: elevenLabsSchema.partial(),
  }).partial().strict(),
  ears: talkEarsSchema.partial(),
  keepWarmMinutes: keepWarmSchema,
}).partial().strict();

export type VoiceTalkPatch = z.infer<typeof talkPatchSchema>;

/** The parts of a talk change that name a program or model on this PC: changed on the PC only, never through the door. */
export function talkPathsIn(patch: VoiceTalkPatch): string[] {
  const out: string[] = [];
  for (const k of ['program', 'model', 'voiceFile'] as const) if (patch.speech?.speechcpp?.[k] !== undefined) out.push(`speech.speechcpp.${k}`);
  for (const k of ['folder', 'model', 'voiceRef'] as const) if (patch.speech?.audiocpp?.[k] !== undefined) out.push(`speech.audiocpp.${k}`);
  if (patch.speech?.kokoro?.folder !== undefined) out.push('speech.kokoro.folder');
  for (const k of ['vadFolder', 'asrFolder'] as const) if (patch.ears?.[k] !== undefined) out.push(`ears.${k}`);
  return out;
}

/** Each field of an object schema read on its own: a field that is missing or does not pass keeps its default. */
function readFields<T extends object>(schema: z.AnyZodObject, raw: unknown, into: T): T {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  for (const [k, field] of Object.entries(schema.shape)) {
    const parsed = (field as z.ZodTypeAny).safeParse(r[k]);
    if (parsed.success && parsed.data !== undefined) (into as Record<string, unknown>)[k] = parsed.data;
  }
  return into;
}

function readTalk(raw: unknown): VoiceTalkSettings {
  const out = structuredClone(DEFAULT_VOICE_SETTINGS.talk);
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const speech = (r.speech && typeof r.speech === 'object' ? r.speech : {}) as Record<string, unknown>;
  // a model or effort missing from the file is the saved runtime's own, never the default runtime's
  const runtime = talkBrainSchema.shape.runtime.safeParse((r.brain as { runtime?: unknown } | undefined)?.runtime);
  if (runtime.success) out.brain = { runtime: runtime.data, ...TALK_BRAIN_DEFAULTS[runtime.data], endpoint: '' };
  readFields(talkBrainSchema, r.brain, out.brain);
  readFields(talkEarsSchema, r.ears, out.ears);
  readFields(speechCppSchema, speech.speechcpp, out.speech.speechcpp);
  readFields(audioCppSchema, speech.audiocpp, out.speech.audiocpp);
  readFields(kokoroSchema, speech.kokoro, out.speech.kokoro);
  readFields(openAiCompatibleSchema, speech.openaiCompatible, out.speech.openaiCompatible);
  readFields(elevenLabsSchema, speech.elevenlabs, out.speech.elevenlabs);
  const engine = z.enum(SPEECH_ENGINES).safeParse(speech.engine);
  if (engine.success) out.speech.engine = engine.data;
  const warm = keepWarmSchema.safeParse(r.keepWarmMinutes);
  if (warm.success) out.keepWarmMinutes = warm.data;
  return out;
}

const copy = (s: VoiceSettings): VoiceSettings => ({ ...s, limits: { ...s.limits }, hermes: { ...s.hermes }, talk: structuredClone(s.talk) });

export class VoiceSettingsStore {
  private readonly file: string;
  private value: VoiceSettings;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'voice', 'settings.json');
    this.value = this.read();
  }

  get(): VoiceSettings {
    return copy(this.value);
  }

  update(patch: VoiceSettingsPatch): VoiceSettings {
    const next: VoiceSettings = { ...this.value, ...patch, limits: { ...this.value.limits, ...(patch.limits ?? {}) }, hermes: { ...this.value.hermes, ...(patch.hermes ?? {}) } } as VoiceSettings;
    return this.save(next);
  }

  /**
   * A change to Voice talk's settings (the voice-talk module's route), merged part by part. A change of the brain's runtime
   * starts from that runtime's own model and effort (TALK_BRAIN_DEFAULTS), unless the same change names them.
   */
  updateTalk(patch: VoiceTalkPatch): VoiceSettings {
    const t = this.value.talk, s = patch.speech ?? {};
    const runtime = patch.brain?.runtime ?? t.brain.runtime;
    // the local brain's chosen server stays chosen across a switch to another runtime and back
    const brain = runtime === t.brain.runtime ? t.brain : { runtime, ...TALK_BRAIN_DEFAULTS[runtime], endpoint: t.brain.endpoint };
    const talk: VoiceTalkSettings = {
      brain: { ...brain, ...(patch.brain ?? {}) },
      speech: {
        engine: s.engine ?? t.speech.engine,
        speechcpp: { ...t.speech.speechcpp, ...(s.speechcpp ?? {}) },
        audiocpp: { ...t.speech.audiocpp, ...(s.audiocpp ?? {}) },
        kokoro: { ...t.speech.kokoro, ...(s.kokoro ?? {}) },
        openaiCompatible: { ...t.speech.openaiCompatible, ...(s.openaiCompatible ?? {}) },
        elevenlabs: { ...t.speech.elevenlabs, ...(s.elevenlabs ?? {}) },
      },
      ears: { ...t.ears, ...(patch.ears ?? {}) },
      keepWarmMinutes: patch.keepWarmMinutes ?? t.keepWarmMinutes,
    };
    return this.save({ ...this.value, path: patch.path ?? this.value.path, talk });
  }

  private save(next: VoiceSettings): VoiceSettings {
    this.value = copy(next);
    writeJsonAtomic(this.file, { version: SETTINGS_VERSION, ...this.value });
    return this.get();
  }

  /** Unknown or damaged files fall back to the defaults field by field: off stays the default for anything unreadable. */
  private read(): VoiceSettings {
    let raw: unknown;
    try {
      if (!fs.existsSync(this.file)) return structuredClone(DEFAULT_VOICE_SETTINGS);
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return structuredClone(DEFAULT_VOICE_SETTINGS);
    }
    const out = structuredClone(DEFAULT_VOICE_SETTINGS);
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    for (const [k, schema] of Object.entries(settingsPatchSchema.shape)) {
      if (k === 'limits' || k === 'hermes') continue;
      const parsed = (schema as z.ZodTypeAny).safeParse(r[k]);
      if (parsed.success && parsed.data !== undefined) (out as unknown as Record<string, unknown>)[k] = parsed.data;
    }
    readFields(limitsSchema, r.limits, out.limits);
    readFields(hermesSchema, r.hermes, out.hermes);
    const voicePath = z.enum(VOICE_PATHS).safeParse(r.path);
    if (voicePath.success) out.path = voicePath.data;
    out.talk = readTalk(r.talk);
    return out;
  }
}
