import { BrowsePath } from '../setup/BrowsePath';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Cpu, FolderOpen, Volume2 } from 'lucide-react';
import { AUDIOCPP_CONTEXT, AUDIOCPP_EXPERT_CACHE, AUDIOCPP_MEASURED_OPTIONS, DRAMA3_LICENCE, KOKORO_CURATED_VOICES, KOKORO_LICENCE, KOKORO_SPEED, SPEECH_NEEDS, SPEECHCPP_MAX_INSTRUCTIONS, SPEECHCPP_TEMPERATURE, TALK_END_SILENCE, type AudioCppContext, type AudioCppExpertCache, type SpeechEngineId, type TalkBrainRuntime, type TalkPieces, type VoiceTalkSettings as TalkSettings } from '@shared/voice';
import { AUDIOCPP_16GB_WARNING, voiceCardLabel, type VoiceCardInfo } from '@shared/voice-setup';
import type { TalkCheck, TalkEndpointsView, TalkLocalEndpoint, TalkModelsView, TalkVoicesView, VoiceTalkView } from '@shared/voice-talk-settings';
import { RUNTIME_NAME } from '@shared/identity';
import { modelLabel } from '@shared/models';
import { effortChoice, type RuntimeModel } from '@shared/unified';
import { shellNavigator, useApp } from '../store';
import { useModuleOn } from '../modules';
import { desktop } from '../workspaces/desktop';
import { voiceApi, type VoiceTalkPatch } from './voice-api';
import { useVoice } from './store';
import { speechServerSummary } from './VoiceCall';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from '../workspaces/settings/rows';

/**
 * Voice talk in Settings (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package I), shown only while the voice-talk module is
 * on: which way a call is held (GPT-Live, the default, or the talk path), the brain, the speech engine and its server, the
 * hearing models' folders, how long a speech server is kept warm, and a Check of each part that starts nothing. Program
 * and model paths are changed on the PC only: through the remote door they are shown, read-only, with the reason. Every
 * word on the page is for the owner; what is missing is said as what to do.
 */

/** The one sentence on what the talk path is. */
export const TALK_ABOUT = 'The talk path hears you on this PC, has an agent you choose answer and act with the same confirmations as GPT-Live, and speaks with a voice engine on this PC.';
const ENGINE_LABEL: Record<SpeechEngineId, string> = { speechcpp: 'speech.cpp', audiocpp: 'audio.cpp (NVIDIA, 16 GB)', kokoro: 'Kokoro-82M (CPU, 350 MB)', 'openai-compatible': 'A speech server on this PC', elevenlabs: 'ElevenLabs (not available yet)' };
/** audio.cpp's server gets no acting cues: said, not silently ignored. */
export const AUDIOCPP_NO_CUES = 'Acting cues, variation and longer pieces are speech.cpp settings. audio.cpp is sent the reply sentence by sentence with no cues (it hasn’t been tested whether its Drama 3 follows them); the agent’s delivery note is shown beside its reply but not used.';
export const KOKORO_NO_CUES = 'Acting cues, variation and longer pieces are speech.cpp settings. Kokoro-82M runs on your processor sentence by sentence with no cues; the agent’s delivery note is shown beside its reply but not used.';
export const KOKORO_NO_SERVER_WARM_NOTE = 'Kokoro-82M runs on your processor inside Lattice Aspect — there is no background speech server to keep warm or unload.';
/** A memory option's choice as offered: the measured one says so, the others say they were not. */
const measuredMark = (measured: boolean) => (measured ? ' (measured)' : ' (not measured)');
/** Each runtime's own effort words, offered for its default model and for a model its list lacks (a listed model offers
 * its own, BrainFields); empty is the runtime's default. */
const EFFORTS: Record<TalkBrainRuntime, string[]> = { codex: ['minimal', 'low', 'medium', 'high', 'xhigh'], claude: ['low', 'medium', 'high', 'xhigh', 'max'], local: [] };
/** Said when the local brain has no server it can use; the button beside it opens Local models' one-press setup. */
export const NO_LOCAL_SERVER = 'No local model server is running. Local models sets one up in one click, with a model and a long context window picked for this PC; start it there, then choose it here.';
const WINDOW_FROM: Record<NonNullable<TalkLocalEndpoint['window']>['source'], string> = { owner: 'your figure in Local models', server: 'the server', 'model list': 'the server’s model list', 'launch settings': 'its launch settings' };
const PC_ONLY = 'Paths can be changed on the PC only.';
/** With a built-in speaker the agent's note goes after "How to speak", or nowhere when that is empty. */
export const SPEAKER_NOTE_ADDED = 'With a speaker, the agent’s note is added after How to speak, never written into the words.';
export const SPEAKER_NOTE_UNUSED = 'With a speaker and nothing in How to speak, the agent’s note is not used: this model takes its delivery from How to speak.';
/** The other engine has none of speech.cpp's delivery settings: said, not silently ignored. */
export const NO_DELIVERY_SETTINGS = 'Acting cues, variation and longer pieces are speech.cpp settings. This server is sent the reply sentence by sentence with no cues; the agent’s delivery note is shown beside its reply but not used.';

type Loaded<T> = T | { error: string } | undefined;
const failed = <T extends object>(x: Loaded<T> | 'checking'): x is { error: string } => !!x && typeof x === 'object' && 'error' in x;

/** Settings › Remote and voice: Voice talk, while its module is on (updates live when Voice setup turns it on, V8). */
export function VoiceTalkSettings() {
  return useModuleOn('voice-talk') ? <TalkSettingsLoader /> : null;
}

function TalkSettingsLoader() {
  const toast = useApp((s) => s.toast);
  const [view, setView] = useState<Loaded<VoiceTalkView>>();
  const [check, setCheck] = useState<Loaded<TalkCheck> | 'checking'>();
  const [voices, setVoices] = useState<Loaded<TalkVoicesView>>();
  const [busy, setBusy] = useState(false);
  const [models, setModels] = useState<TalkModelsView | { error: string }>();
  const [endpoints, setEndpoints] = useState<TalkEndpointsView | { error: string }>();
  const [now, setNow] = useState(() => Date.now());
  const runtime = view && !failed(view) ? view.talk.brain.runtime : undefined;
  const warm = view && !failed(view) && view.speechServer && view.speechServer.users === 0 ? view.speechServer : undefined;
  // N1: tick while warm speech server banner is visible and refresh once warmUntil passes
  useEffect(() => {
    if (!warm) return;
    const t = window.setInterval(() => {
      const tNow = Date.now();
      setNow(tNow);
      if (warm.warmUntil && tNow >= Date.parse(warm.warmUntil)) {
        void voiceApi.talkSettings().then(setView).catch(() => undefined);
      }
    }, 15_000);
    return () => window.clearInterval(t);
  }, [warm]);
  // the local brain's servers: Local models' list, each read on this PC (asked when Local model is chosen, and on Refresh)
  const loadEndpoints = () => voiceApi.talkEndpoints().then(setEndpoints).catch((e) => setEndpoints({ error: `Couldn’t read the local model servers (${(e as Error).message}).` }));
  useEffect(() => { if (runtime === 'local') void loadEndpoints(); }, [runtime]);
  // the brain's runtime's own models, asked again whenever the runtime changes and on Try again (the service keeps each
  // list a minute, never one that failed)
  const [modelsAsk, setModelsAsk] = useState(0);
  useEffect(() => {
    if (!runtime || runtime === 'local') return;
    let live = true;
    setModels(undefined);
    voiceApi.talkModels(runtime).then((m) => live && setModels(m)).catch((e) => live && setModels({ error: `${RUNTIME_NAME[runtime]}’s models could not be listed. ${(e as Error).message}` }));
    return () => { live = false; };
  }, [runtime, modelsAsk]);
  const retryModels = () => setModelsAsk((n) => n + 1);
  const loadVoices =() => voiceApi.talkVoices().then(setVoices).catch((e) => setVoices({ error: (e as Error).message }));
  const runCheck = () => { setCheck('checking'); voiceApi.talkCheck().then(setCheck).catch((e) => setCheck({ error: (e as Error).message })); void loadVoices(); };
  useEffect(() => {
    let live = true;
    voiceApi.talkSettings().then((v) => live && setView(v)).catch((e) => live && setView({ error: (e as Error).message }));
    voiceApi.talkVoices().then((v) => live && setVoices(v)).catch((e) => live && setVoices({ error: (e as Error).message }));
    return () => { live = false; };
  }, []);
  if (!view) return <div className="vc-talk"><SetLabel>Voice talk</SetLabel><SetNote>Reading Voice talk settings…</SetNote></div>;
  if (failed(view)) return <div className="vc-talk"><SetLabel>Voice talk</SetLabel><SetNote tone="err">{view.error}</SetNote></div>;
  const save = async (patch: VoiceTalkPatch, ok?: string) => {
    setBusy(true);
    try {
      setView(await voiceApi.saveTalk(patch));
      if (ok) toast(ok, 'ok');
      // what a check said no longer holds once something changed: it is asked again, so nothing saved stands unexplained
      if (check) runCheck(); else if (patch.speech) void loadVoices();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const unloadSpeech = async () => {
    setBusy(true);
    try {
      const nextStatus = await voiceApi.unloadSpeech();
      useVoice.setState({ status: nextStatus });
      setView(await voiceApi.talkSettings());
      toast('Speech server unloaded.', 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const chooseFolder = desktop.bridge?.files?.chooseFolder;
  const browse = chooseFolder && !view.viaDoor ? () => chooseFolder().then((r) => (r && 'path' in r && r.path ? r.path : undefined)) : undefined;
  const nav = shellNavigator();
  const openLocalModels = nav?.openLocalModels ? () => nav.openLocalModels!() : undefined;
  return <TalkSettingsBody view={view} check={check} voices={voices} models={models} onRetryModels={retryModels} endpoints={endpoints} busy={busy} now={now} onSave={save} onCheck={runCheck} onUnloadSpeech={() => void unloadSpeech()} browse={browse} onRefreshEndpoints={() => void loadEndpoints()} onOpenLocalModels={openLocalModels} />;
}

export interface TalkSettingsBodyProps {
  view: VoiceTalkView;
  check?: TalkCheck | { error: string } | 'checking';
  voices?: TalkVoicesView | { error: string };
  /** The brain runtime's models for the picker; undefined while they are asked for. */
  models?: TalkModelsView | { error: string };
  /** Asks for the models again after a list that could not be read. */
  onRetryModels?: () => void;
  busy?: boolean;
  /** Current clock ms for the warm speech server countdown (ticks live in TalkSettingsLoader, N1). */
  now?: number;
  onSave: (patch: VoiceTalkPatch, ok?: string) => void | Promise<void>;
  onCheck: () => void;
  /** Unloads a warm speech server Lattice Aspect started itself (2026-11-27). */
  onUnloadSpeech?: () => void;
  /** Windows' folder dialog, on the PC's desktop app only. */
  browse?: () => Promise<string | undefined>;
  /** The local brain's servers (Local models' list as read now); undefined while they are asked for. */
  endpoints?: TalkEndpointsView | { error: string };
  onRefreshEndpoints?: () => void;
  /** Opens Local models, whose first card sets a server up in one press. */
  onOpenLocalModels?: () => void;
}

/** The section as drawn from what the service said: no request of its own (the tests draw it this way). */
export function TalkSettingsBody({ view, check, voices, models, onRetryModels, endpoints, busy = false, now = Date.now(), onSave, onCheck, onUnloadSpeech, browse, onRefreshEndpoints, onOpenLocalModels }: TalkSettingsBodyProps) {
  const t = view.talk, door = view.viaDoor, speech = t.speech;
  const [runs, setRuns] = useState<'app' | 'owner'>(speech.speechcpp.program ? 'app' : 'owner');
  useEffect(() => { if (speech.speechcpp.program) setRuns('app'); }, [speech.speechcpp.program]);
  const notReady = check && check !== 'checking' && !failed(check) && !check.ready;
  const engines = view.engines.includes(speech.engine) ? view.engines : [...view.engines, speech.engine];
  const later = view.brains.filter((b) => !b.available);

  return (
    <div className="vc-talk">
      <SetLabel>Voice talk</SetLabel>
      <SetGroup>
        <SetRow
          id="voice-talk-path"
          name="Voice path for calls"
          hint={TALK_ABOUT}
          detail="GPT-Live stays the default until you switch. On the talk path an agent words its own answers, where GPT-Live speaks the app’s own recorded words. Either way nothing changes without the confirmations you set above."
          extra={view.path === 'talk' && notReady ? <SetNote tone="warn">Calls can’t start on the talk path until every part of the check below is ready.</SetNote> : undefined}
        >
          <div className="seg" role="group" aria-label="Voice path for calls">
            <button type="button" aria-pressed={view.path === 'live'} disabled={busy} onClick={() => view.path !== 'live' && void onSave({ path: 'live' }, 'Calls use GPT-Live.')}>GPT-Live</button>
            <button type="button" aria-pressed={view.path === 'talk'} disabled={busy} onClick={() => view.path !== 'talk' && void onSave({ path: 'talk' }, 'Calls use the talk path.')}>Talk path</button>
          </div>
        </SetRow>

        <SetRow
          id="voice-talk-brain"
          name="Brain"
          hint={t.brain.runtime === 'local'
            ? 'A model on this PC’s graphics card listens to what you say and answers, with no subscription. It’s only used once a call starts.'
            : 'The agent that listens to what you say and answers on the talk path. It starts with a call and stops when it ends.'}
          detail="Codex and Claude run on your own subscription. Local model uses a model server from Local models on this PC, with the same tools and confirmations; how well it uses them depends on the model."
          extra={
            <>
              {t.brain.runtime === 'local'
                ? <LocalBrainFields talk={t} endpoints={endpoints} busy={busy} onSave={onSave} onRefresh={onRefreshEndpoints} onOpenLocalModels={onOpenLocalModels} />
                : <BrainFields talk={t} models={models} busy={busy} onSave={onSave} onRetry={onRetryModels} />}
              {later.length ? <SetNote>Not yet: {later.map((b) => b.name).join(', ')}.</SetNote> : null}
            </>
          }
        >
          <select aria-label="Brain" value={t.brain.runtime} disabled={busy} onChange={(e) => void onSave({ brain: { runtime: e.target.value as TalkBrainRuntime } })}>
            {view.brains.map((b) => <option key={b.id} value={b.id} disabled={!b.available}>{b.available ? b.name : `${b.name} (not yet)`}</option>)}
          </select>
        </SetRow>

        <SetRow
          id="voice-talk-engine"
          name="Speech engine"
          hint="What gives the talk path its voice."
          detail="speech.cpp runs a speech model on this PC’s graphics card. audio.cpp runs its own Drama 3 package on an NVIDIA card, started and stopped by Lattice Aspect. A speech server on this PC is any server that answers the OpenAI speech request; Lattice Aspect only connects to it."
          extra={speech.engine === 'elevenlabs' ? <SetNote tone="warn">ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.</SetNote> : undefined}
        >
          <select aria-label="Speech engine" value={speech.engine} disabled={busy} onChange={(e) => void onSave({ speech: { engine: e.target.value as SpeechEngineId } })}>
            {engines.map((e) => <option key={e} value={e} disabled={!view.engines.includes(e)}>{ENGINE_LABEL[e]}</option>)}
          </select>
        </SetRow>

        {speech.engine === 'speechcpp' ? (
          <>
            <SetRow name="Speech server address" hint="Where the speech.cpp server listens on this PC." extra={<TextField label="Speech server address" value={speech.speechcpp.url} placeholder="http://127.0.0.1:8093" busy={busy} onSave={(url) => onSave({ speech: { speechcpp: { url } } }, 'Address saved.')} />} />
            <SetRow
              name="Who runs the speech server"
              hint={runs === 'app' ? 'Lattice Aspect starts it for a call and stops it when it is no longer needed.' : 'You run it yourself; Lattice Aspect only connects to the address above.'}
              extra={door ? <SetNote>{PC_ONLY}</SetNote> : undefined}
            >
              <div className="seg" role="group" aria-label="Who runs the speech server">
                <button type="button" aria-pressed={runs === 'app'} disabled={busy || door} onClick={() => setRuns('app')}>Lattice Aspect starts it</button>
                <button type="button" aria-pressed={runs === 'owner'} disabled={busy || door} onClick={() => { setRuns('owner'); if (speech.speechcpp.program) void onSave({ speech: { speechcpp: { program: '' } } }, 'Lattice Aspect will only connect to your server.'); }}>I run it myself</button>
              </div>
            </SetRow>
            {runs === 'app' ? (
              <>
                <SetRow name="Speech server program" hint="The speech.cpp program Lattice Aspect starts." extra={<PathField label="Speech server program" value={speech.speechcpp.program} door={door} busy={busy} placeholder="The program’s full path on this PC" onSave={(program) => onSave({ speech: { speechcpp: { program } } }, 'Program saved.')} />} />
                <SetRow name="Speech model file" hint="The model the server speaks with." extra={<PathField label="Speech model file" value={speech.speechcpp.model} door={door} busy={busy} placeholder="The model file’s full path on this PC" onSave={(model) => onSave({ speech: { speechcpp: { model } } }, 'Model saved.')} />} />
                <SetRow
                  name="Graphics card"
                  hint={view.recommendedCard
                    ? (view.cards && view.cards.length === 1
                      ? `Only graphics card found on this PC: ${view.recommendedCard}.`
                      : `Lattice Aspect picks ${view.recommendedCard} automatically (most free memory not driving a display). Choose another card from the list found on this PC if you prefer.`)
                    : 'Chosen from the graphics cards found on this PC.'}
                  extra={<CardPicker cards={view.cards ?? []} recommended={view.recommendedCard} value={speech.speechcpp.device} busy={busy} onPick={(device) => onSave({ speech: { speechcpp: { device } } }, device ? `Card set to ${device}.` : 'Card set to automatic.')} />}
                />
              </>
            ) : null}
            <SetRow
              name="Voice file"
              hint="The single voice every sentence of a call speaks with (a voice file or a reference recording with its transcript beside it). Without one, Drama 3 changes voice between sentences."
              extra={
                <>
                  {voices && !failed(voices) && voices.engine === 'speechcpp' && voices.voices.some((v) => /^[A-Za-z]:[\\/]/.test(v.id)) && !door ? (
                    <div className="set-fields">
                      <select aria-label="Voice" value={speech.speechcpp.voiceFile} disabled={busy} onChange={(e) => void onSave({ speech: { speechcpp: { voiceFile: e.target.value } } }, 'Voice saved.')}>
                        {!voices.voices.some((v) => v.id === speech.speechcpp.voiceFile) && speech.speechcpp.voiceFile ? <option value={speech.speechcpp.voiceFile}>{speech.speechcpp.voiceFile}</option> : null}
                        {voices.voices.filter((v) => /^[A-Za-z]:[\\/]/.test(v.id)).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                      </select>
                      {/\.wav$/i.test(speech.speechcpp.voiceFile) ? <SamplePlayButton path={speech.speechcpp.voiceFile} disabled={busy} /> : null}
                    </div>
                  ) : /\.wav$/i.test(speech.speechcpp.voiceFile) && !door ? (
                    <div className="set-fields"><SamplePlayButton path={speech.speechcpp.voiceFile} disabled={busy} /></div>
                  ) : null}
                  <PathField label="Voice file" value={speech.speechcpp.voiceFile} door={door} busy={busy} placeholder="The voice file’s full path on this PC" onSave={(voiceFile) => onSave({ speech: { speechcpp: { voiceFile } } }, 'Voice file saved.')} />
                </>
              }
            />
            <SetRow name="Speaker" hint="A voice built into the model, by its name, such as sohee for Qwen3-TTS. Used when no voice file is chosen; empty with no voice file lets the model pick one." extra={<TextField label="Speaker" value={speech.speechcpp.speaker} placeholder="None: the voice file, or the model’s choice" busy={busy} onSave={(speaker) => onSave({ speech: { speechcpp: { speaker } } }, 'Speaker saved.')} />} />
            <SetRow name="Language" hint="The language the voice speaks, such as en. Sent only when set." extra={<TextField label="Language" value={speech.speechcpp.language} placeholder="The model’s own" busy={busy} onSave={(language) => onSave({ speech: { speechcpp: { language } } }, 'Language saved.')} />} />
            <SetRow name="How to speak" hint={`Plain words for how the voice should sound, for a model that takes them, such as Qwen3-TTS 1.7B; Drama 3 refuses them. Sent only when set; at most ${SPEECHCPP_MAX_INSTRUCTIONS} characters.`} extra={<TextField label="How to speak" value={speech.speechcpp.instructions} placeholder="Nothing sent" busy={busy} onSave={(instructions) => onSave({ speech: { speechcpp: { instructions } } }, 'How to speak saved.')} />} />
            <SetRow name="Voices" hint="The voices the speech server offers now." extra={<VoiceList voices={voices} fromFile={!!speech.speechcpp.voiceFile.trim()} />} />
            <DeliveryRows cpp={speech.speechcpp} busy={busy} onSave={onSave} />
          </>
        ) : speech.engine === 'audiocpp' ? (
          <AudioCppRows talk={t} voices={voices} cards={view.cards} door={door} busy={busy} browse={browse} onSave={onSave} />
        ) : speech.engine === 'kokoro' ? (
          <KokoroRows talk={t} door={door} busy={busy} browse={browse} onSave={onSave} />
        ) : speech.engine === 'openai-compatible' ? (
          <>
            <SetRow
              name="Speech server"
              hint="Its address on this PC and, if it asks for one, its model."
              extra={
                <>
                  <TextField label="Speech server address" value={speech.openaiCompatible.url} placeholder="http://127.0.0.1:8880" busy={busy} onSave={(url) => onSave({ speech: { openaiCompatible: { url } } }, 'Address saved.')} />
                  <TextField label="Speech server model" value={speech.openaiCompatible.model} placeholder="Its own default model" busy={busy} onSave={(model) => onSave({ speech: { openaiCompatible: { model } } }, 'Model saved.')} />
                </>
              }
            />
            <SetRow name="Voice" hint="The voice the call speaks with." extra={<VoicePicker voices={voices} value={speech.openaiCompatible.voice} busy={busy} onPick={(voice) => onSave({ speech: { openaiCompatible: { voice } } }, 'Voice saved.')} />} />
            <SetRow name="Delivery" hint={NO_DELIVERY_SETTINGS} />
          </>
        ) : null}

        <SetRow
          id="voice-talk-ears"
          name="Hearing models"
          hint="The two model folders the talk path listens with. If they aren’t on this PC, Set up voice downloads them, but only when you click it."
          detail="The voice-activity model (Silero VAD) finds where you start and stop speaking; the speech-recognition model (Parakeet TDT 0.6B v2, int8) writes down what you said. Both come from the sherpa-onnx releases and run on this PC."
          extra={
            <>
              <PathField label="Voice-activity model folder" value={t.ears.vadFolder} door={door} busy={busy} reason={false} placeholder="The folder that holds the voice-activity model" browse={browse} onSave={(vadFolder) => onSave({ ears: { vadFolder } }, 'Folder saved.')} />
              <PathField label="Speech-recognition model folder" value={t.ears.asrFolder} door={door} busy={busy} placeholder="The folder that holds the speech-recognition model" browse={browse} onSave={(asrFolder) => onSave({ ears: { asrFolder } }, 'Folder saved.')} />
            </>
          }
        />

        <SetRow id="voice-talk-wait" name="How long to wait after you stop speaking" hint={`How long a pause means you have finished, so a pause mid-sentence does not cut you off. This wait is added to the start of every reply. From ${TALK_END_SILENCE.min} to ${TALK_END_SILENCE.max} ms; ${TALK_END_SILENCE.default} unless you change it. From the next call.`}>
          <span className="set-range">
            <input key={t.ears.endSilenceMs} className="set-num" type="number" aria-label="How long to wait after you stop speaking" min={TALK_END_SILENCE.min} max={TALK_END_SILENCE.max} step={50} defaultValue={t.ears.endSilenceMs} disabled={busy}
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (!Number.isInteger(n) || n < TALK_END_SILENCE.min || n > TALK_END_SILENCE.max || n === t.ears.endSilenceMs) return;
                void onSave({ ears: { endSilenceMs: n } }, `Waits ${n} ms from the next call.`);
              }} />
            <em className="set-unit">ms</em>
          </span>
        </SetRow>

        <SetRow
          id="voice-talk-warm"
          name="Keep the speech server warm"
          hint="0 unloads the speech server as soon as the call ends (default for new installs). Keeping it warm speeds up your next call, holding about 22 GB VRAM (speech.cpp) or about 9.7 GB VRAM and 17 GB RAM (audio.cpp). It always stops when Lattice Aspect quits."
          extra={
            <>
              {speech.engine === 'kokoro' ? <SetNote>{KOKORO_NO_SERVER_WARM_NOTE}</SetNote> : null}
              {view.speechServer && view.speechServer.users === 0 ? (
                <div className="vc-server" role="status">
                  <p>{speechServerSummary(view.speechServer, now)}</p>
                  {onUnloadSpeech ? <button type="button" className="btn sm" disabled={busy} onClick={onUnloadSpeech}>Unload speech server</button> : null}
                </div>
              ) : null}
            </>
          }
        >
          <span className="set-range">
            <input key={t.keepWarmMinutes} className="set-num" type="number" aria-label="Keep the speech server warm" min={0} max={120} step={1} defaultValue={t.keepWarmMinutes} disabled={busy}
              onBlur={(e) => {
                const n = Number(e.target.value);
                if (!Number.isInteger(n) || n < 0 || n > 120 || n === t.keepWarmMinutes) return;
                void onSave({ keepWarmMinutes: n });
              }} />
            <em className="set-unit">min</em>
          </span>
        </SetRow>

        <SetRow id="voice-talk-check" name="Check the talk path" hint="Checks hearing, the brain and the voice on this PC without starting a call." extra={<CheckResult check={check} />}>
          <button type="button" className="btn sm" disabled={busy || check === 'checking'} onClick={onCheck}>{check === 'checking' ? 'Checking…' : 'Check'}</button>
        </SetRow>
      </SetGroup>
    </div>
  );
}

/** The catalog row a saved model id names: by its id, or by a name the runtime resolved to it (Claude's "haiku"). */
export const modelRow = (models: readonly RuntimeModel[], id: string): RuntimeModel | undefined => (id ? models.find((m) => m.id === id) ?? models.find((m) => m.aliases?.includes(id)) : undefined);
/** A model as the picker shows it: its name and version ("Opus 5.6"), as every agent's picker does. Claude Code names its
 * models without a version ("Opus") until it is signed in; the version is then taken from the model's own id. */
export const modelOption = (m: Pick<RuntimeModel, 'id' | 'label'>): string => {
  if (!m.label || m.label === m.id) return modelLabel(m.id);
  const bare = /^([A-Za-z]+)( \([a-z]+\))?$/.exec(m.label), named = modelLabel(m.id);
  return bare && named.startsWith(`${bare[1]} `) ? `${named}${bare[2] ?? ''}` : m.label;
};

/**
 * The brain's model and effort (2026-11-17, the owner: "Make sure every model is available"): the model is picked from every row
 * the runtime's CLI lists (GET /voice/talk/models), by name and version, with the runtime's default and the saved model kept
 * selectable even when the list does not have it. No model is ever typed (2026-12-25, the owner: "That is not acceptable for a
 * public beta. We need a model selector with its version like we do for any other agent"): a list that cannot be read says
 * why and offers Try again, and the default and the saved model can still be chosen meanwhile. The efforts offered are the
 * chosen model's own when the list names them; for the runtime's default, or a model not in the list, each runtime's own
 * effort words as before.
 */
function BrainFields({ talk, models, busy, onSave, onRetry }: { talk: TalkSettings; models?: TalkModelsView | { error: string }; busy: boolean; onSave: TalkSettingsBodyProps['onSave']; onRetry?: () => void }) {
  const { runtime, effort } = talk.brain, saved = talk.brain.model, name = RUNTIME_NAME[runtime];
  // a list for another runtime (asked before the runtime changed) is not this one's: still asking
  const list = models && !failed(models) && models.runtime === runtime ? models : undefined;
  const problem = models ? (failed(models) ? models.error : models.runtime === runtime ? models.problem : null) : null;
  const row = list && !list.problem ? modelRow(list.models, saved) : undefined;
  // the chosen model's own efforts when the list names it; else the runtime's own words, as before
  const efforts = row ? row.efforts : EFFORTS[runtime] ?? [];
  const pick = (id: string) => {
    if (id === (row?.id ?? saved)) return;
    const next = list ? modelRow(list.models, id) : undefined;
    // an effort the new model does not take is cleared with it, so a call never starts on a pair the runtime refuses
    void onSave({ brain: { model: id, ...(effort && next && !next.efforts.includes(effort) ? { effort: '' } : {}) } }, 'Model saved.');
  };
  return (
    <>
      <div className="set-fields">
        <select aria-label="Brain model" value={row?.id ?? saved} disabled={busy || (!list && !problem)} onChange={(e) => pick(e.target.value)}>
          <option value="">{name}’s own default model</option>
          {saved && !row ? <option value={saved}>{list && !problem ? `${modelLabel(saved)} (not in ${name}’s list)` : modelLabel(saved)}</option> : null}
          {(list?.models ?? []).map((m) => <option key={m.id} value={m.id}>{modelOption(m)}</option>)}
        </select>
        <select aria-label="Brain effort" value={effort} disabled={busy} onChange={(e) => void onSave({ brain: { effort: e.target.value } })}>
          <option value="">Default effort</option>
          {effort && !efforts.includes(effort) ? <option value={effort} disabled={!!row}>{row ? `${effort} (this model does not take it)` : effort}</option> : null}
          {efforts.map((w) => <option key={w} value={w}>{row ? effortChoice(row, w) : w}</option>)}
        </select>
        {problem && onRetry ? <button type="button" className="btn sm" disabled={busy} onClick={onRetry}>Try again</button> : null}
      </div>
      {problem ? <SetNote tone="warn">{problem}</SetNote> : !list ? <SetNote>Asking {name} for its models…</SetNote> : null}
      {row && !row.efforts.length ? <SetNote>{name} lists no effort levels for this model, so it uses its default.</SetNote> : null}
    </>
  );
}

/** A server as the local brain's picker lists it: its name, the model it serves and its window. */
export const endpointOption = (e: TalkLocalEndpoint): string => [e.label, e.models[0], e.window ? `${e.window.tokens.toLocaleString('en-US')}-token window` : undefined].filter(Boolean).join(' · ');

/**
 * The local brain's server and model (2026-11-23): picked from the servers of Local models' list that answer now with a
 * window they say. A chosen server that stopped stays shown, marked, with why. With none running the section says so and
 * offers Local models, whose first card sets one up in one press (a link to it, not a copy of it). Nothing here starts
 * anything; the brain is first asked when a call starts.
 */
export function LocalBrainFields({ talk, endpoints, busy, onSave, onRefresh, onOpenLocalModels }: { talk: TalkSettings; endpoints?: TalkEndpointsView | { error: string }; busy: boolean; onSave: TalkSettingsBodyProps['onSave']; onRefresh?: () => void; onOpenLocalModels?: () => void }) {
  if (!endpoints) return <SetNote>Looking for local model servers on this PC…</SetNote>;
  if (failed(endpoints)) return <SetNote tone="err">{endpoints.error}</SetNote>;
  const usable = endpoints.endpoints.filter((e) => e.running && e.window);
  const saved = talk.brain.endpoint, chosen = endpoints.endpoints.find((e) => e.id === saved);
  const live = chosen && chosen.running && chosen.window ? chosen : undefined;
  const model = talk.brain.model;
  return (
    <>
      <div className="set-fields">
        <select aria-label="Local model server" value={saved} disabled={busy || (!usable.length && !saved)} onChange={(e) => e.target.value !== saved && void onSave({ brain: { endpoint: e.target.value, model: '' } }, 'Server saved.')}>
          <option value="">{usable.length ? 'Choose a running server' : 'No server is running'}</option>
          {saved && !live ? <option value={saved}>{chosen ? `${chosen.label} (not running)` : `${saved} (not in Local models)`}</option> : null}
          {usable.map((e) => <option key={e.id} value={e.id}>{endpointOption(e)}</option>)}
        </select>
        {onRefresh ? <button type="button" className="btn sm ghost" disabled={busy} onClick={onRefresh}>Refresh</button> : null}
      </div>
      {live && live.models.length > 1 ? (
        <div className="set-fields">
          <select aria-label="Brain model" value={model} disabled={busy} onChange={(e) => void onSave({ brain: { model: e.target.value } }, 'Model saved.')}>
            <option value="">The model it serves first ({live.models[0]})</option>
            {model && !live.models.includes(model) ? <option value={model}>{`${model} (not served now)`}</option> : null}
            {live.models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </div>
      ) : null}
      {live ? <SetNote>{`${model || live.models[0]} on ${live.label} at ${live.host}, with a ${live.window!.tokens.toLocaleString('en-US')}-token window (from ${WINDOW_FROM[live.window!.source]}). No subscription: it runs on this PC.`}</SetNote> : null}
      {chosen && !live ? <SetNote tone="warn">{chosen.problem ?? `${chosen.label} cannot be used now.`}</SetNote> : null}
      {saved && !chosen ? <SetNote tone="warn">The server chosen before is not in Local models’ list now: it may have stopped. Start it in Local models, or choose another.</SetNote> : null}
      {!usable.length ? (
        <div className="vc-local-none">
          <SetNote tone="warn">{NO_LOCAL_SERVER}</SetNote>
          {endpoints.localModels
            ? onOpenLocalModels ? <button type="button" className="btn sm" onClick={onOpenLocalModels}><Cpu size={13} aria-hidden /> Open Local models</button> : null
            : <SetNote>Turn on Local models in Settings › Modules first.</SetNote>}
        </div>
      ) : null}
    </>
  );
}

/**
 * audio.cpp (2026-11-23): its program folder, its own Drama 3 package and a voice reference (paths: on the PC only), and the
 * memory options as a fixed allow-list, the measured value of each marked so. What it needs is said in measured figures.
 * Lattice Aspect always starts its server, on a free loopback port, so it has no address to set.
 */
export function AudioCppRows({ talk, voices, cards, door, busy, browse, onSave }: { talk: TalkSettings; voices?: TalkVoicesView | { error: string }; cards?: VoiceCardInfo[]; door: boolean; busy: boolean; browse?: () => Promise<string | undefined>; onSave: TalkSettingsBodyProps['onSave'] }) {
  const a = talk.speech.audiocpp, m = AUDIOCPP_MEASURED_OPTIONS;
  const refs = voices && !failed(voices) && voices.engine === 'audiocpp' ? voices.voices : [];
  const nvidiaCards = (cards ?? []).filter((c) => c.vendor === 'nvidia');
  return (
    <>
      <SetRow name="What it needs" hint={SPEECH_NEEDS.audiocpp} detail={`Lattice Aspect starts its server for a call on a free port that only this PC can reach, and stops it when it is no longer needed. Only audio.cpp’s own Drama 3 package loads in it; speech.cpp’s Drama 3 file does not. Drama 3 is under the ${DRAMA3_LICENCE}.`} extra={<SetNote tone="warn">{AUDIOCPP_16GB_WARNING}</SetNote>} />
      {nvidiaCards.length === 1 ? <SetRow name="Graphics card" hint={`Uses your ${voiceCardLabel(nvidiaCards[0]!)} (CUDA).`} /> : nvidiaCards.length > 1 ? <SetRow name="Graphics card" hint="audio.cpp chooses its CUDA card itself (Lattice Aspect does not pass a device flag to audio.cpp)." /> : null}
      <SetRow name="Program folder" hint="The folder of an unpacked audio.cpp release, holding audiocpp_server.exe." extra={<PathField label="audio.cpp program folder" value={a.folder} door={door} busy={busy} browse={browse} placeholder="The folder’s full path on this PC" onSave={(folder) => onSave({ speech: { audiocpp: { folder } } }, 'Program folder saved.')} />} />
      <SetRow name="Drama 3 package" hint="audio.cpp’s Drama 3 package (a .gguf file made for audio.cpp)." extra={<PathField label="audio.cpp Drama 3 package" value={a.model} door={door} busy={busy} placeholder="The package’s full path on this PC" onSave={(model) => onSave({ speech: { audiocpp: { model } } }, 'Package saved.')} />} />
      <SetRow
        name="Voice reference"
        hint="A recording of the voice (.wav) with its transcript in a .txt of the same name beside it, so every sentence uses the same voice. Without one, Drama 3 changes voice between sentences."
        extra={
          <>
            {refs.length > 0 && !door ? (
              <div className="set-fields">
                <select aria-label="Voices beside it" value={a.voiceRef} disabled={busy} onChange={(e) => void onSave({ speech: { audiocpp: { voiceRef: e.target.value } } }, 'Voice reference saved.')}>
                  {refs.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
                {a.voiceRef.trim() ? <SamplePlayButton path={a.voiceRef.trim()} disabled={busy} /> : null}
              </div>
            ) : a.voiceRef.trim() && !door ? (
              <div className="set-fields"><SamplePlayButton path={a.voiceRef.trim()} disabled={busy} /></div>
            ) : null}
            <PathField label="Voice reference" value={a.voiceRef} door={door} busy={busy} placeholder="The recording’s full path on this PC" onSave={(voiceRef) => onSave({ speech: { audiocpp: { voiceRef } } }, 'Voice reference saved.')} />
            {voices && failed(voices) ? <SetNote tone="err">{voices.error}</SetNote> : voices && voices.problem ? <SetNote>{voices.problem}</SetNote> : null}
          </>
        }
      />
      <SetRow name="Experts read from disk" hint="Drama 3’s experts are read from the package as they are needed, so the card holds only some of them. On was measured; off keeps every expert on the card, which was not measured and needs far more of its memory.">
        <Toggle label="Experts read from disk" checked={a.diskExperts} disabled={busy} onChange={(diskExperts) => void onSave({ speech: { audiocpp: { diskExperts } } }, diskExperts ? 'Experts are read from disk from the next start.' : 'Every expert stays on the card from the next start.')} />
      </SetRow>
      <SetRow name="Expert cache" hint={`How many experts the card keeps at hand. ${m.expertCache} was measured; the others were not.`}>
        <select aria-label="Expert cache" value={a.expertCache} disabled={busy} onChange={(e) => void onSave({ speech: { audiocpp: { expertCache: Number(e.target.value) as AudioCppExpertCache } } }, 'Expert cache saved.')}>
          {AUDIOCPP_EXPERT_CACHE.map((n) => <option key={n} value={n}>{`${n}${measuredMark(n === m.expertCache)}`}</option>)}
        </select>
      </SetRow>
      <SetRow name="Context length" hint={`How much of the reply the model keeps in view, in tokens. ${m.contextLength.toLocaleString('en-US')} was measured; the others were not.`}>
        <select aria-label="Context length" value={a.contextLength} disabled={busy} onChange={(e) => void onSave({ speech: { audiocpp: { contextLength: Number(e.target.value) as AudioCppContext } } }, 'Context length saved.')}>
          {AUDIOCPP_CONTEXT.map((n) => <option key={n} value={n}>{`${n.toLocaleString('en-US')}${measuredMark(n === m.contextLength)}`}</option>)}
        </select>
      </SetRow>
      <SetRow name="Experts kept in RAM" hint="Not offered: keeping every expert in the PC’s memory took over 33 GB of RAM while it loaded and had to be stopped." />
      <SetRow name="Delivery" hint={AUDIOCPP_NO_CUES} />
    </>
  );
}

/**
 * Kokoro-82M (2026-11-27): local CPU voice inside sherpa-onnx-node, zero VRAM, no background speech server.
 */
export function KokoroRows({ talk, door, busy, browse, onSave }: { talk: TalkSettings; door: boolean; busy: boolean; browse?: () => Promise<string | undefined>; onSave: TalkSettingsBodyProps['onSave'] }) {
  const k = talk.speech.kokoro;
  const known = KOKORO_CURATED_VOICES.some((v) => v.id === k.speaker);
  return (
    <>
      <SetRow
        name="What it needs"
        hint={SPEECH_NEEDS.kokoro}
        detail={`Kokoro-82M runs inside Lattice Aspect on your processor (no background speech server to keep warm or unload). Under ${KOKORO_LICENCE}; espeak-ng-data is excluded and replaced with Lattice Aspect’s text normaliser and tech lexicon so no words are skipped.`}
      />
      <SetRow name="Model folder" hint="The unpacked kokoro-multi-lang-v1_0 folder holding model.onnx, voices.bin, tokens.txt and lexicon-us-en.txt." extra={<PathField label="Kokoro-82M model folder" value={k.folder} door={door} busy={busy} browse={browse} placeholder="The folder’s full path on this PC" onSave={(folder) => onSave({ speech: { kokoro: { folder } } }, 'Kokoro folder saved.')} />} />
      <SetRow
        name="Voice"
        hint="One voice used for every sentence of every call. Play sample synthesizes locally on your processor once downloaded."
        extra={
          <div className="set-fields">
            <select aria-label="Kokoro voice" value={k.speaker} disabled={busy} onChange={(e) => void onSave({ speech: { kokoro: { speaker: e.target.value } } }, 'Voice saved.')}>
              {!known && k.speaker ? <option value={k.speaker}>{k.speaker}</option> : null}
              {KOKORO_CURATED_VOICES.map((v) => <option key={v.id} value={v.id}>{`${v.name} — ${v.description}`}</option>)}
            </select>
            {k.folder.trim() ? <SamplePlayButton url={voiceApi.kokoroSampleUrl(k.speaker)} disabled={busy} /> : null}
          </div>
        }
      />
      <SetRow name="Speed" hint={`How fast Kokoro speaks (${KOKORO_SPEED.min} to ${KOKORO_SPEED.max}; ${KOKORO_SPEED.default} is normal).`}>
        <span className="set-range">
          <input key={k.speed} className="set-num" type="number" aria-label="Kokoro speed" min={KOKORO_SPEED.min} max={KOKORO_SPEED.max} step={0.05} defaultValue={k.speed} disabled={busy}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (!Number.isFinite(n) || n < KOKORO_SPEED.min || n > KOKORO_SPEED.max || n === k.speed) return;
              void onSave({ speech: { kokoro: { speed: n } } }, `Speed set to ${n}.`);
            }} />
          <em className="set-unit">×</em>
        </span>
      </SetRow>
      <SetRow name="Delivery" hint={KOKORO_NO_CUES} />
    </>
  );
}

/**
 * speech.cpp's delivery (2026-11-18, the owner: "It just doesn't sound natural"): acting cues on or off, the variation
 * (Drama 3's temperature) and how much is said in one piece. None is a path, so each can be changed through the remote
 * door too; each is read when a call starts. Untouched, each keeps what the talk path did before.
 */
function DeliveryRows({ cpp, busy, onSave }: { cpp: TalkSettings['speech']['speechcpp']; busy: boolean; onSave: TalkSettingsBodyProps['onSave'] }) {
  const { min, max } = SPEECHCPP_TEMPERATURE;
  // a built-in speaker (no voice file) means a model that reads a bracket aloud: the note never goes into the text
  // (server/voice/talk/speech/speechcpp.ts, speechCppCueStyle)
  const speakerOnly = !cpp.voiceFile.trim() && !!cpp.speaker.trim();
  const cueNote = !speakerOnly || !cpp.cues ? undefined : cpp.instructions.trim() ? SPEAKER_NOTE_ADDED : SPEAKER_NOTE_UNUSED;
  const pieces = (p: TalkPieces) => { if (p !== cpp.pieces) void onSave({ speech: { speechcpp: { pieces: p } } }, p === 'longer' ? 'Longer pieces from the next call.' : p === 'whole' ? 'Whole thoughts from the next call.' : 'Sentence by sentence from the next call.'); };
  return (
    <>
      <SetRow
        id="voice-talk-cues"
        name="Acting cues"
        hint="The agent notes how each reply should sound, such as “warm, relaxed pace”, and the voice is told before each piece; its laughs and sighs are acted too. Off, the words are spoken plainly and the agent is not asked for the note."
        extra={cueNote ? <SetNote>{cueNote}</SetNote> : undefined}
      >
        <Toggle label="Acting cues" checked={cpp.cues} disabled={busy} onChange={(cues) => void onSave({ speech: { speechcpp: { cues } } }, cues ? 'Acting cues on from the next call.' : 'Acting cues off from the next call.')} />
      </SetRow>
      <SetRow
        id="voice-talk-variation"
        name="Variation"
        hint={`How freely the voice varies its delivery. Lower is steadier and less performed, higher livelier and less predictable. Empty uses the model’s own (Drama 3: 1, Qwen3-TTS: 0.9); from ${min} to ${max}.`}
      >
        <span className="set-range">
          <input key={cpp.temperature} className="set-num" type="number" aria-label="Variation" min={min} max={max} step={0.05} defaultValue={cpp.temperature || ''} placeholder="Own" disabled={busy}
            onBlur={(e) => {
              const raw = e.target.value.trim(), n = raw === '' ? 0 : Number(raw);
              if (!Number.isFinite(n) || (n !== 0 && (n < min || n > max)) || n === cpp.temperature) return;
              void onSave({ speech: { speechcpp: { temperature: n } } }, n ? `Variation ${n} from the next call.` : 'Variation back to the model’s own from the next call.');
            }} />
        </span>
      </SetRow>
      <SetRow
        id="voice-talk-pieces"
        name="How much is said at once"
        hint="Sentence by sentence starts soonest, but each sentence is made on its own, so the voice can start afresh at each one. Longer pieces keep the first piece as quick, then say up to three sentences in one go, so the voice keeps its flow. Whole thoughts never say fewer than eight words at a time except at the end of a reply, so a short opening is joined to what follows: the smoothest, and it starts a little later."
        detail="A held piece is let go early when the agent goes to do something, or (except a piece under eight words with whole thoughts) when the voice would otherwise fall quiet. When you talk over the voice, a piece you heard part of counts as heard, so with longer pieces the reply marked cut off can show words you did not hear."
      >
        <div className="seg" role="group" aria-label="How much is said at once">
          <button type="button" aria-pressed={cpp.pieces === 'sentences'} disabled={busy} onClick={() => pieces('sentences')}>Sentence by sentence</button>
          <button type="button" aria-pressed={cpp.pieces === 'longer'} disabled={busy} onClick={() => pieces('longer')}>Longer pieces</button>
          <button type="button" aria-pressed={cpp.pieces === 'whole'} disabled={busy} onClick={() => pieces('whole')}>Whole thoughts</button>
        </div>
      </SetRow>
    </>
  );
}

/** Plays a local reference .wav or Kokoro CPU sample in the browser without starting any speech server (V7). */
function SamplePlayButton({ path, url, disabled }: { path?: string; url?: string; disabled?: boolean }) {
  const src = url ?? (path ? voiceApi.voiceSampleUrl(path) : '');
  const ref = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => () => { ref.current?.pause(); }, []);
  useEffect(() => { ref.current?.pause(); setPlaying(false); }, [src]);
  const toggle = () => {
    if (!src) return;
    if (playing && ref.current) { ref.current.pause(); setPlaying(false); return; }
    const el = ref.current ?? new Audio();
    ref.current = el;
    el.src = src;
    el.onended = () => setPlaying(false);
    el.onerror = () => setPlaying(false);
    setPlaying(true);
    void el.play().catch(() => setPlaying(false));
  };
  return (
    <button type="button" className="btn sm ghost" disabled={disabled} onClick={toggle}>
      <Volume2 size={13} aria-hidden /> {playing ? 'Stop sample' : 'Play sample'}
    </button>
  );
}

/** Graphics card picker populated from detected hardware (2026-11-27: never a typed device field). */
function CardPicker({ cards, recommended, value, busy, onPick }: { cards: VoiceCardInfo[]; recommended?: string; value: string; busy: boolean; onPick: (v: string) => unknown }) {
  const saved = value.trim();
  const matched = saved ? cards.find((c) => c.name.toLowerCase() === saved.toLowerCase()) : undefined;
  return (
    <div className="set-fields">
      <select aria-label="Graphics card" value={matched?.name ?? saved} disabled={busy} onChange={(e) => void onPick(e.target.value)}>
        <option value="">{recommended ? `Automatic (${recommended})` : 'Automatic (detected card)'}</option>
        {saved && !matched ? <option value={saved}>{`${saved} (saved earlier)`}</option> : null}
        {cards.map((c, idx) => <option key={c.id ?? `${c.name}-${idx}`} value={c.name}>{voiceCardLabel(c)}</option>)}
      </select>
    </div>
  );
}

function TextField({ label, value, placeholder, busy, onSave }: { label: string; value: string; placeholder?: string; busy: boolean; onSave: (v: string) => unknown }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <div className="set-fields">
      <input aria-label={label} placeholder={placeholder} value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)} />
      <button type="button" className="btn sm" disabled={busy || draft.trim() === value} onClick={() => void onSave(draft.trim())}>Save</button>
    </div>
  );
}

/** A program, model or folder on this PC: changed on the PC only; through the remote door shown as it is. */
function PathField({ label, value, door, busy, placeholder, browse, reason = true, onSave }: { label: string; value: string; door: boolean; busy: boolean; placeholder: string; browse?: () => Promise<string | undefined>; reason?: boolean; onSave: (v: string) => unknown }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  if (door) {
    return (
      <>
        <div className="set-fields" role="group" aria-label={label}><span className="mono">{value || 'None chosen'}</span></div>
        {reason ? <SetNote>{PC_ONLY}</SetNote> : null}
      </>
    );
  }
  return (
    <div className="set-fields">
      <input aria-label={label} placeholder={placeholder} value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)} />
      {browse ? <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void browse().then((p) => { if (p) setDraft(p); })}><FolderOpen size={13} aria-hidden /> Browse</button> : <BrowsePath disabled={busy} initialPath={draft} onPick={setDraft} />}
      <button type="button" className="btn sm" disabled={busy || draft.trim() === value} onClick={() => void onSave(draft.trim())}>Save</button>
    </div>
  );
}

function VoiceList({ voices, fromFile = true }: { voices?: TalkVoicesView | { error: string }; fromFile?: boolean }) {
  if (!voices) return <SetNote>Asking the speech server for its voices…</SetNote>;
  if (failed(voices)) return <SetNote tone="err">{voices.error}</SetNote>;
  if (voices.problem) return <SetNote tone="warn">{voices.problem}</SetNote>;
  const uses = voices.chosen === 'none' ? 'The call lets the model pick a voice.' : fromFile ? `The call uses “${voices.chosen}”, from the voice file.` : `The call uses the speaker “${voices.chosen}”.`;
  return <SetNote>{voices.voices.length ? `It offers ${voices.voices.map((v) => v.name).join(', ')}.` : 'It lists no voices.'} {uses}</SetNote>;
}

function VoicePicker({ voices, value, busy, onPick }: { voices?: TalkVoicesView | { error: string }; value: string; busy: boolean; onPick: (v: string) => unknown }) {
  const list = voices && !failed(voices) ? voices.voices : [];
  const names = value && !list.some((v) => v.id === value) ? [{ id: value, name: value }, ...list] : list;
  return (
    <>
      <div className="set-fields">
        <select aria-label="Voice" value={value} disabled={busy} onChange={(e) => void onPick(e.target.value)}>
          <option value="">The server’s own voice</option>
          {names.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      </div>
      {voices && failed(voices) ? <SetNote tone="err">{voices.error}</SetNote> : voices?.problem ? <SetNote tone="warn">{voices.problem}</SetNote> : null}
    </>
  );
}

function CheckResult({ check }: { check?: TalkCheck | { error: string } | 'checking' }): ReactNode {
  if (!check || check === 'checking') return null;
  if (failed(check)) return <SetNote tone="err">{check.error}</SetNote>;
  return (
    <div className="vc-talk-check" role="status">
      {check.parts.map((p) => (
        <div key={p.id} className="vc-talk-part" data-part={p.id}>
          <b>{p.ready ? <CircleCheck size={13} aria-hidden className="set-sign ok" /> : <CircleAlert size={13} aria-hidden className="set-sign warn" />} {p.title}: {p.ready ? 'ready' : 'not ready'}</b>
          {p.lines.map((line, i) => <SetNote key={i} tone={p.ready ? undefined : 'warn'}>{line}</SetNote>)}
        </div>
      ))}
    </div>
  );
}
