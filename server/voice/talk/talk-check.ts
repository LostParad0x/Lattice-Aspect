import fs from 'node:fs';
import path from 'node:path';
import { RUNTIME_NAME } from '../../../shared/identity.js';
import { DRAMA3_LICENCE, KOKORO_LICENCE, SPEECH_NEEDS, TALK_BRAIN_RUNTIMES, type TalkEarsSettings, type TalkSpeechSettings, type VoiceTalkSettings } from '../../../shared/voice.js';
import type { TalkBrainChoice, TalkCheck, TalkCheckPart, TalkVoicesView } from '../../../shared/voice-talk-settings.js';
import type { BrainRegistry } from './brain/registry.js';
import { ASR_FILES, VAD_FILES, checkEarsAddon, checkEarsModels } from './ears.js';
import { createSpeechEngine, speechEngineProblem, type SpeechAt } from './speech/factory.js';
import { listAudioCppVoices, voiceRefName } from './speech/audiocpp.js';
import { kokoroSpeakerLabel, listKokoroVoices } from './speech/kokoro.js';
import { speechCppRequestVoice } from './speech/speechcpp.js';
import type { SpeechEngine, SpeechVoice } from './types.js';
import type { LocalEndpointConfig } from '../../local/endpoints.js';

/**
 * Voice talk's check (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package I): each part of the talk path as it stands on
 * this PC, in sentences for the owner, without starting a call. Hearing: the speech-recognition library and the two model
 * folders (package D's checks). The brain: every runtime the settings know, through the brain registry (package F1); a
 * runtime is only looked for, never started. The voice: the configured engine (package B1), its files when Agentic OS
 * runs the server, and the server's own health and voices, reached on this PC's loopback address only. Nothing here loads
 * a model, starts a process of its own or writes anything.
 *
 * Who runs speech.cpp is not a setting of its own: Agentic OS starts the server when its program is named, and only
 * connects to the address when it is not (the owner runs it himself). The settings page offers it as that choice.
 */

export interface TalkCheckDeps {
  brains: BrainRegistry;
  env: NodeJS.ProcessEnv;
  /** The app's Local models list now, for the local brain (2026-11-23); none when left out. */
  localEndpoints?: () => readonly LocalEndpointConfig[];
  /** Whether the speech-recognition library is installed (null when it is): package D's checkEarsAddon. */
  earsAddon: () => string | null;
  /** The configured speech engine, unguarded: nothing is said through it here (audio.cpp's at its server's address). */
  engine: (speech: TalkSpeechSettings, at?: SpeechAt) => SpeechEngine;
  /** Where the audio.cpp server the app started listens now, when one runs (2026-11-23); none when left out. */
  audioUrl?: () => string | undefined;
}

export const defaultCheckDeps = (brains: BrainRegistry): TalkCheckDeps => ({
  brains,
  env: process.env,
  earsAddon: () => checkEarsAddon(),
  engine: (speech, at) => createSpeechEngine(speech, { guard: false, ...(at ? { at } : {}) }),
});

/** Each runtime as the brain picker names it: the local brain is "Local model", not the Local agents' runtime name. */
const runtimeName = (id: string) => (id === 'local' ? 'Local model' : (RUNTIME_NAME as Record<string, string>)[id] ?? id);

/** Every runtime the settings know, the registered ones first in their order, and whether each can be a brain. */
export function brainChoices(brains: BrainRegistry): TalkBrainChoice[] {
  const registered = new Set(brains.list().map((r) => r.id as string));
  return TALK_BRAIN_RUNTIMES.map((id) => ({ id, name: runtimeName(id), available: registered.has(id) }));
}

/** Agentic OS starts speech.cpp itself when its program is named; otherwise it only connects to the owner's server. audio.cpp's
 * server is always the app's (2026-11-23). */
export const appRunsSpeechServer = (speech: TalkSpeechSettings) => (speech.engine === 'speechcpp' && !!speech.speechcpp.program.trim()) || speech.engine === 'audiocpp';

type Found = 'file' | 'folder' | null;
function found(p: string): Found {
  try { const s = fs.statSync(p); return s.isFile() ? 'file' : s.isDirectory() ? 'folder' : null; } catch { return null; }
}

// ---------------------------------------------------------------- hearing

const EAR_FOLDERS = [
  { key: 'vadFolder', files: VAD_FILES, what: 'voice-activity model', model: 'Silero VAD' },
  { key: 'asrFolder', files: ASR_FILES, what: 'speech-recognition model', model: 'Parakeet TDT 0.6B v2 (int8)' },
] as const;

function earsPart(folders: TalkEarsSettings, addon: string | null): TalkCheckPart {
  const lines: string[] = [];
  let ready = true;
  if (addon) { ready = false; lines.push('The speech-recognition library is missing from this copy of Lattice Aspect. Install Lattice Aspect again to bring it back.'); }
  for (const f of EAR_FOLDERS) {
    const folder = folders[f.key].trim();
    const choose = `Choose the folder that holds the ${f.what} (${f.model}, from the sherpa-onnx releases).`;
    if (!folder) { ready = false; lines.push(choose); continue; }
    if (!path.isAbsolute(folder)) { ready = false; lines.push(`The folder for the ${f.what} must be a full path on this PC. ${choose}`); continue; }
    if (found(folder) !== 'folder') { ready = false; lines.push(`The folder chosen for the ${f.what} is not there any more. ${choose}`); continue; }
    const absent = f.files.filter((name) => found(path.join(folder, name)) !== 'file');
    if (absent.length) { ready = false; lines.push(`The folder chosen for the ${f.what} does not hold the whole model: ${absent.length} of its ${f.files.length} files ${absent.length === 1 ? 'is' : 'are'} missing. ${choose}`); continue; }
    lines.push(`The ${f.what} is in place.`);
  }
  // package D's own check is the authority: what it still finds missing is said too, so the two can never disagree
  if (ready) { const missing = checkEarsModels(folders).missing; if (missing.length) { ready = false; lines.push(...missing); } }
  if (ready) lines.push('Hearing is ready. The models load when a call starts, not before.');
  return { id: 'ears', title: 'Hearing', ready, lines };
}

// ---------------------------------------------------------------- the brain

function brainPart(talk: VoiceTalkSettings, brains: TalkCheck['brains'], endpoints: readonly LocalEndpointConfig[]): TalkCheckPart {
  const chosen = brains.find((b) => b.id === talk.brain.runtime);
  const name = runtimeName(talk.brain.runtime);
  if (!chosen || !chosen.available) {
    const can = brains.filter((b) => b.available).map((b) => b.name);
    return { id: 'brain', title: 'The brain', ready: false, lines: [`${name} cannot be a voice call's brain yet.${can.length ? ` Choose ${can.join(' or ')}.` : ''}`] };
  }
  if (chosen.missing.length) return { id: 'brain', title: 'The brain', ready: false, lines: [...chosen.missing] };
  if (talk.brain.runtime === 'local') {
    const server = endpoints.find((e) => e.id === talk.brain.endpoint)?.label ?? 'the chosen server';
    const model = talk.brain.model ? `the model ${talk.brain.model}` : 'the model it serves';
    return { id: 'brain', title: 'The brain', ready: true, lines: [`A local model is ready to be the brain: ${model} on ${server}, on this PC with no subscription. It is first asked when a call begins.`] };
  }
  const model = talk.brain.model ? `the model ${talk.brain.model}` : `${name}'s default model`;
  const effort = talk.brain.effort ? ` at ${talk.brain.effort} effort` : '';
  return { id: 'brain', title: 'The brain', ready: true, lines: [`${name} is ready to be the brain, with ${model}${effort}. It starts when a call begins, not before.`] };
}

// ---------------------------------------------------------------- the voice

/** The voice a call asks the configured engine for (audio.cpp: its voice reference's path, '' for the model's own). */
export function chosenVoice(speech: TalkSpeechSettings): string {
  if (speech.engine === 'speechcpp') return speechCppRequestVoice(speech.speechcpp);
  if (speech.engine === 'audiocpp') return speech.audiocpp.voiceRef.trim();
  if (speech.engine === 'kokoro') return speech.kokoro.speaker.trim() || 'af_heart';
  if (speech.engine === 'openai-compatible') return speech.openaiCompatible.voice.trim();
  return speech.elevenlabs.voice;
}

async function speechPart(talk: VoiceTalkSettings, deps: TalkCheckDeps): Promise<TalkCheckPart> {
  const speech = talk.speech, lines: string[] = [];
  const part = (ready: boolean): TalkCheckPart => ({ id: 'speech', title: 'The voice', ready, lines });
  if (speech.engine === 'openai-compatible' && !speech.openaiCompatible.url.trim()) {
    lines.push('Enter the address of the speech server on this PC, such as http://127.0.0.1:8880.');
    return part(false);
  }
  const problem = speechEngineProblem(speech);
  if (problem) {
    lines.push(problem);
    if (speech.engine === 'audiocpp') lines.push(SPEECH_NEEDS.audiocpp);
    if (speech.engine === 'kokoro') lines.push(SPEECH_NEEDS.kokoro);
    return part(false);
  }
  if (speech.engine === 'audiocpp') return audioCppPart(talk, deps, lines);
  if (speech.engine === 'kokoro') return kokoroPart(talk, deps, lines);

  let ready = true;
  const runs = appRunsSpeechServer(speech);
  if (speech.engine === 'speechcpp') {
    const c = speech.speechcpp;
    if (runs) {
      if (found(c.program) !== 'file') { ready = false; lines.push('The speech server program you chose is not on this PC any more. Choose it again.'); }
      if (!c.model.trim()) { ready = false; lines.push('Choose the speech model file Lattice Aspect starts the server with.'); }
      else if (found(c.model) !== 'file') { ready = false; lines.push('The speech model file you chose is not there any more. Choose it again.'); }
    }
    if (c.voiceFile.trim() && found(c.voiceFile) !== 'file') { ready = false; lines.push('The voice file you chose is not there any more. Choose it again, or clear it to let the model pick a voice.'); }
  }

  const engine = deps.engine(speech);
  const down = await engine.health();
  if (down) {
    if (runs) lines.push(`The speech server is not running now. Lattice Aspect starts it when a call begins${talk.keepWarmMinutes ? ` and keeps it warm for ${talk.keepWarmMinutes} minute${talk.keepWarmMinutes === 1 ? '' : 's'} after` : ''}.`);
    else { ready = false; lines.push(down, 'Start your speech server, then check again.'); }
    if (ready) lines.push('The voice is ready to start.');
    return part(ready);
  }
  lines.push('The speech server is answering.');
  let voices: SpeechVoice[] = [];
  try { voices = await engine.voices(); } catch (error) { ready = false; lines.push((error as Error).message); return part(ready); }
  const chosen = chosenVoice(speech);
  lines.push(voices.length ? `It offers ${voices.length} voice${voices.length === 1 ? '' : 's'}: ${voices.slice(0, 8).map((v) => v.name).join(', ')}${voices.length > 8 ? ', …' : ''}.` : 'It lists no voices.');
  if (speech.engine === 'speechcpp' && chosen === 'none') lines.push('No voice file is chosen, so the model picks a voice.');
  else if (!chosen) lines.push('No voice is chosen, so the server uses its own.');
  else if (voices.length && !voices.some((v) => v.id === chosen)) {
    ready = false;
    const fromFile = speech.engine === 'speechcpp' && !!speech.speechcpp.voiceFile.trim();
    lines.push(fromFile ? `The server does not offer the voice “${chosen}” from the voice file you chose. Add it when you start your server, or choose another voice file.`
      : speech.engine === 'speechcpp' ? `The server does not offer the speaker “${chosen}”. Choose one of the voices above, or a voice file.`
        : `The server does not offer the voice “${chosen}”. Choose one of its voices.`);
  }
  if (ready) lines.push('The voice is ready.');
  return part(ready);
}

/** audio.cpp's part (2026-11-23): its files are in place (speechEngineProblem said so); the server is the app's, so while it
 * is not running the check says it starts with a call, with what it needs in measured figures. */
async function audioCppPart(talk: VoiceTalkSettings, deps: TalkCheckDeps, lines: string[]): Promise<TalkCheckPart> {
  const a = talk.speech.audiocpp, url = deps.audioUrl?.();
  let ready = true;
  if (url) {
    const down = await deps.engine(talk.speech, { url }).health();
    if (down) { ready = false; lines.push(down); } else lines.push('The audio.cpp server Lattice Aspect started is answering.');
  } else lines.push(`The audio.cpp server is not running now. Lattice Aspect starts it when a call begins and loads Drama 3 before the call goes live, which takes about 10 seconds, or nearer a minute the first time after the PC starts, while its package is read from the drive${talk.keepWarmMinutes ? `; it is kept warm for ${talk.keepWarmMinutes} minute${talk.keepWarmMinutes === 1 ? '' : 's'} after` : ''}.`);
  lines.push(a.voiceRef.trim() ? `It speaks with the voice “${voiceRefName(a.voiceRef)}”, from its reference recording and transcript.` : 'No voice reference is chosen, so it speaks with the model’s own voice.');
  lines.push(SPEECH_NEEDS.audiocpp, `Drama 3 is under the ${DRAMA3_LICENCE}.`);
  if (ready) lines.push('The voice is ready to start.');
  return { id: 'speech', title: 'The voice', ready, lines };
}

/** Kokoro-82M's part (2026-11-27): files are on disk, runs in-process on CPU via sherpa-onnx-node (no background speech server). */
function kokoroPart(talk: VoiceTalkSettings, deps: TalkCheckDeps, lines: string[]): TalkCheckPart {
  const addon = deps.earsAddon();
  if (addon) {
    lines.push('The sherpa-onnx library is missing from this copy of Lattice Aspect. Install Lattice Aspect again to bring it back.');
    return { id: 'speech', title: 'The voice', ready: false, lines };
  }
  const k = talk.speech.kokoro;
  lines.push(`Kokoro-82M is in place and runs on your processor inside Lattice Aspect (no background speech server to keep warm or unload).`);
  lines.push(`It speaks as ${kokoroSpeakerLabel(k.speaker)} for every sentence of every call.`);
  lines.push(SPEECH_NEEDS.kokoro, `Kokoro-82M is under ${KOKORO_LICENCE} (espeak-ng-data excluded).`);
  lines.push('The voice is ready.');
  return { id: 'speech', title: 'The voice', ready: true, lines };
}

/**
 * The whole check: each part's readiness and what to do about it. Starts nothing and loads no model. Each brain's CLI is
 * looked up off the service's thread (the registry's locateAsync), side by side, so a slow PATH lookup holds nothing up.
 */
export async function checkTalk(talk: VoiceTalkSettings, deps: TalkCheckDeps): Promise<TalkCheck> {
  // the local brain reads its server from the settings checked and the Local models list; the CLI brains ignore both
  const endpoints = deps.localEndpoints?.() ?? [], c = { settings: talk.brain, localEndpoints: () => endpoints };
  const brains = await Promise.all(brainChoices(deps.brains).map(async (b) => ({ ...b, missing: (await deps.brains.locateAsync(b.id, deps.env, c)).missing })));
  const parts = [earsPart(talk.ears, deps.earsAddon()), brainPart(talk, brains, endpoints), await speechPart(talk, deps)];
  return { ready: parts.every((p) => p.ready), checkedAt: new Date().toISOString(), parts, brains };
}

/** Lists local voice files (.voice.gguf and .wav+.txt references) in a folder so Voice settings shows the same choices as Voice setup. */
function listSpeechCppFolderVoices(folder: string): SpeechVoice[] {
  const dir = String(folder ?? '').trim();
  if (!dir || !path.win32.isAbsolute(dir)) return [];
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: SpeechVoice[] = [];
  const lower = new Set(names.map((n) => n.toLowerCase()));
  for (const n of names.sort((a, b) => a.localeCompare(b))) {
    if (/\.voice\.gguf$/i.test(n)) {
      const full = path.win32.join(dir, n);
      out.push({ id: full, name: n.replace(/\.voice\.gguf$/i, ''), engine: 'speechcpp', source: 'owner', description: n });
    } else if (/\.wav$/i.test(n) && lower.has(n.replace(/\.wav$/i, '.txt').toLowerCase())) {
      const full = path.win32.join(dir, n);
      out.push({ id: full, name: voiceRefName(full), engine: 'speechcpp', source: 'owner', description: n });
    }
  }
  return out;
}

/** The configured engine's voices for the picker; the reason in plain words when they cannot be listed. */
export async function listVoices(speech: TalkSpeechSettings, deps: Pick<TalkCheckDeps, 'engine'>): Promise<TalkVoicesView> {
  const view = (voices: SpeechVoice[], problem: string | null): TalkVoicesView => ({
    engine: speech.engine, chosen: chosenVoice(speech), problem,
    voices: voices.map((v) => ({ id: v.id, name: v.name, source: v.source, ...(v.description ? { description: v.description } : {}) })),
  });
  if (speech.engine === 'openai-compatible' && !speech.openaiCompatible.url.trim()) return view([], 'Enter the address of the speech server on this PC first.');
  // audio.cpp's voices are reference recordings with their transcripts, in the chosen one's folder (the server lists none)
  if (speech.engine === 'audiocpp') {
    const ref = speech.audiocpp.voiceRef.trim();
    return view(ref ? listAudioCppVoices(path.win32.dirname(ref)) : [], ref ? null : 'Choose a voice reference (a .wav with its transcript in a .txt of the same name beside it) to list the others in its folder; without one it speaks with the model’s own voice.');
  }
  if (speech.engine === 'kokoro') return view(listKokoroVoices(), null);
  const problem = speechEngineProblem(speech);
  if (problem) return view([], problem);
  try { return view(await deps.engine(speech).voices(), null); } catch (error) {
    if (speech.engine === 'speechcpp' && speech.speechcpp.voiceFile.trim()) {
      const local = listSpeechCppFolderVoices(path.win32.dirname(speech.speechcpp.voiceFile.trim()));
      if (local.length) return view(local, null);
    }
    return view([], appRunsSpeechServer(speech) ? `${(error as Error).message} Its voices are listed while it runs; Lattice Aspect starts it when a call begins.` : (error as Error).message);
  }
}
