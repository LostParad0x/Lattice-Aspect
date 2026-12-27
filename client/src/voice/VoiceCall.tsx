import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { AudioLines, Ban, Check, CircleAlert, Copy, Cpu, Mic, MicOff, Phone, PhoneOff, RotateCcw, Settings2, X } from 'lucide-react';
import type { VoiceActivityView, VoiceCallView, VoiceCloseReason, VoiceSpeechServerView, VoiceTranscriptLine } from '@shared/voice';
import { useVoice, type StartStage, type TalkView } from './store';
import { shellNavigator } from '../store';
import { moduleOn } from '../modules';
import { desktop } from '../workspaces/desktop';
import { VoiceOrb, VoiceWave, type OrbMode } from './VoiceOrb';
import './voice.css';

/**
 * The call (2026-10-29; docs/voice/README.md): Start and End, the microphone and its level, mute (talking over the voice
 * interrupts it; the owner dropped the Stop talking button, 2026-11-02), Cancel request (the voice layer's own work only), the transcript, changes waiting for confirmation, what
 * Agentic OS did, the connection, elapsed time and the minutes used. Every button here goes to the service; nothing is
 * done on the page's word alone.
 */
export const REASON: Record<VoiceCloseReason, string> = {
  ended: 'you ended it',
  page_closed: 'the page was closed',
  connection_lost: 'connection lost',
  worker_stopped: 'the voice worker stopped',
  inactive: 'nobody spoke for a while',
  abandoned: 'the page stopped answering',
  call_limit: 'call limit reached',
  daily_limit: "today's minutes used up",
  revoked: 'the device lost access',
  disabled: 'voice was switched off',
  shutdown: 'Lattice Aspect was closing',
  start_failed: 'could not start',
};

export function useNow(ms: number, on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms, on]);
  return now;
}

export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** Shown while the browser prompts the person for microphone permission (2026-11-27: never bare "Connecting…"). */
export const MIC_WAIT_CAPTION = 'Waiting for microphone permission — click Allow in the browser prompt.';
export const MIC_WAIT_CAPTION_DESKTOP = 'Checking microphone access…';
export const MIC_WAIT_FEED = 'Waiting for you to allow the microphone. Click Allow in the prompt at the top of the window to continue.';
export const MIC_WAIT_FEED_DESKTOP = 'Checking microphone access in Lattice Aspect. If Windows blocks it, allow microphone access in Windows Privacy & security › Microphone.';

export function connectingHeadline(stage?: StartStage, isDesktop = desktop.available): string {
  return stage === 'mic' ? (isDesktop ? 'Checking microphone' : 'Allow the microphone') : 'Connecting you';
}

export function connectingCaption(stage?: StartStage, waiting?: string, isDesktop = desktop.available): string {
  if (stage === 'mic') return isDesktop ? MIC_WAIT_CAPTION_DESKTOP : MIC_WAIT_CAPTION;
  return waiting ? `${waiting.split(/[:;] /)[0]!.replace(/\.$/, '')}…` : 'Connecting…';
}

export function speechServerSummary(server: VoiceSpeechServerView, now: number): string {
  const name = server.engine === 'speechcpp' ? 'speech.cpp' : 'audio.cpp';
  const where = server.device ? ` on ${server.device}` : '';
  if (server.state === 'warm' && server.warmUntil) {
    const mins = Math.max(1, Math.ceil((Date.parse(server.warmUntil) - now) / 60_000));
    return `${name} is still loaded${where} (${server.memory}), kept warm for about ${mins} more minute${mins === 1 ? '' : 's'} so the next call starts at once.`;
  }
  return `${name} is still loaded${where} (${server.memory}).`;
}

function statusLine(call: VoiceCallView | undefined, phase: string, startStage?: StartStage): { tone: string; text: string } {
  if (phase === 'starting' && startStage === 'mic') return { tone: 'busy', text: 'Waiting for microphone' };
  if (phase === 'starting' || call?.state === 'starting') return { tone: 'busy', text: 'Connecting' };
  if (phase === 'ending' || call?.state === 'closing') return { tone: 'busy', text: 'Ending' };
  if (call && call.state === 'live') return { tone: 'live', text: 'Live' };
  if (call && (call.state === 'closed' || call.state === 'failed')) return { tone: call.state === 'failed' ? 'warn' : 'idle', text: 'Ended' };
  return { tone: 'idle', text: 'Ready' };
}

const ACT_ICON: Partial<Record<VoiceActivityView['outcome'], ReactNode>> = {
  done: <Check size={11} />,
  failed: <CircleAlert size={11} />,
  refused: <Ban size={11} />,
  cancelled: <X size={11} />,
};

/** "Speaking" holds for a moment after the last loud frame, so the caption does not flicker between words. */
export function useHeld(on: boolean, ms: number): boolean {
  const last = useRef(0);
  if (on) last.current = Date.now();
  return on || Date.now() - last.current < ms;
}

/**
 * Voice talk (2026-11-17; package J): the transcript as the poll has it, with each line the call's socket streamed in its
 * newer form, and lines the poll has not caught up with yet after it.
 */
export function mergeTalkLines(polled: readonly VoiceTranscriptLine[], streamed: readonly VoiceTranscriptLine[] = []): VoiceTranscriptLine[] {
  if (!streamed.length) return [...polled];
  const fresh = new Map(streamed.map((l) => [l.id, l]));
  const seen = new Set(polled.map((l) => l.id));
  // one line per id: the socket's lines carry the call's own ids since 2026-11-23 (before, every line showed twice). A
  // reply cut before any of it was heard has no words: the call leaves it out of its transcript, and so does this
  return [...polled.map((l) => fresh.get(l.id) ?? l), ...streamed.filter((l) => !seen.has(l.id))].filter((l) => l.text.trim());
}

/** A talk call's state in the caption's words; the levels still say when the owner or the voice is heard. */
export function talkCaption(state: TalkView['state'], speaking: boolean, hearing: boolean): string {
  if (state === 'connecting') return 'Getting the voice ready…';
  if (state === 'thinking') return 'Thinking…';
  if (state === 'speaking' || speaking) return 'Speaking…';
  if (state === 'hearing' || hearing) return 'Hearing you…';
  return 'Listening…';
}

/** The conversation; on the talk path each reply carries its delivery words, and a reply spoken over is marked cut off. */
export function Transcript({ lines, talk, scrollRef }: { lines: readonly VoiceTranscriptLine[]; talk?: TalkView; scrollRef?: Ref<HTMLDivElement> }) {
  return (
    <div className="vc-transcript" ref={scrollRef} aria-label="Transcript" aria-live="polite">
      {lines.map((l) => {
        const delivery = talk?.delivery[l.id], cut = !!talk?.cut[l.id];
        return (
          <div key={l.id} className={`vc-msg s-${l.speaker}${cut ? ' cut' : ''}`}>
            <span className="vc-avatar" aria-hidden>{l.speaker === 'you' ? 'You'.slice(0, 1) : l.speaker === 'app' ? 'A' : ''}</span>
            <div>
              <b>{l.speaker === 'you' ? 'You' : l.speaker === 'assistant' ? 'Voice' : 'Lattice Aspect'}</b>
              {delivery ? <span className="vc-delivery" title={delivery.applied ? 'How the voice was asked to say it' : 'How the voice was asked to say it; this speech engine does not use it'}>{delivery.text}</span> : null}
              {cut ? <span className="vc-delivery vc-cut">cut off</span> : null}
              <p>{l.text}</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The transcript as plain text for the clipboard (2026-11-18: the owner could not get a call's transcript out of the app to
 * show it): one line each, "You: …", "Voice: …" or "Agentic OS: …" (the app's own words), in order, a reply spoken over
 * marked "(cut off)". Built from what the view already shows; nothing is kept or sent anywhere.
 */
export function transcriptText(lines: readonly VoiceTranscriptLine[], talk?: TalkView): string {
  return lines
    .filter((l) => l.text.trim())
    .map((l) => `${l.speaker === 'you' ? 'You' : l.speaker === 'assistant' ? 'Voice' : 'Lattice Aspect'}: ${l.text.replace(/\s+/g, ' ').trim()}${talk?.cut[l.id] ? ' (cut off)' : ''}`)
    .join('\n');
}

/** The browser's clipboard, or a plain reason when this window has none (an insecure page, an old engine). */
const clipboardWrite = (text: string): Promise<void> => (typeof navigator !== 'undefined' && navigator.clipboard?.writeText ? navigator.clipboard.writeText(text) : Promise.reject(new Error('this window has no clipboard access')));

/** Hands the transcript to `write` (the clipboard): "Copied", or why not, in plain words. */
export async function copyTranscript(lines: readonly VoiceTranscriptLine[], talk: TalkView | undefined, write: (text: string) => Promise<void>): Promise<{ ok: boolean; text: string }> {
  const text = transcriptText(lines, talk);
  try {
    if (!text) throw new Error('there is nothing in it yet');
    await write(text);
    return { ok: true, text: 'Copied' };
  } catch (error) {
    return { ok: false, text: `Not copied: ${(error as Error)?.message || 'the clipboard refused'}` };
  }
}

/** Copies the transcript shown to the clipboard, says "Copied", or why the clipboard refused. */
export function CopyTranscript({ lines, talk, write = clipboardWrite }: { lines: readonly VoiceTranscriptLine[]; talk?: TalkView; write?: (text: string) => Promise<void> }) {
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  useEffect(() => {
    if (!said?.ok) return;
    const t = window.setTimeout(() => setSaid(undefined), 2000);
    return () => window.clearTimeout(t);
  }, [said]);
  const copy = async () => setSaid(await copyTranscript(lines, talk, write));
  return (
    <div className="vc-copy">
      <button type="button" className="btn sm ghost" onClick={() => void copy()} title="Copies the conversation as plain text. Nothing is saved or sent anywhere.">
        {said?.ok ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />} Copy transcript
      </button>
      {said ? <span className={said.ok ? 'vc-copy-ok' : 'vc-copy-err'} role="status">{said.text}</span> : null}
    </div>
  );
}

const greeting = (d: Date) => (d.getHours() < 5 ? 'Good evening' : d.getHours() < 12 ? 'Good morning' : d.getHours() < 18 ? 'Good afternoon' : 'Good evening');

function Meter({ label, value, max, text }: { label: string; value: number; max: number; text: string }) {
  const f = max > 0 ? Math.min(1, value / max) : 0;
  return (
    <div className={`vc-meterrow${f >= 0.85 ? ' warn' : ''}`}>
      <span>{label}</span>
      <i role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}><b style={{ transform: `scaleX(${f})` }} /></i>
      <em>{text}</em>
    </div>
  );
}

export function Round({ icon, label, onClick, kind = '', disabled, pressed, title }: { icon: ReactNode; label: string; onClick: () => void; kind?: string; disabled?: boolean; pressed?: boolean; title?: string }) {
  return (
    <button className={`vc-round ${kind}`} onClick={onClick} disabled={disabled} aria-pressed={pressed} title={title ?? label}>
      <span className="vc-round-face">{icon}</span>
      <span className="vc-round-label">{label}</span>
    </button>
  );
}

/** Why voice can't start, exactly, kept folded: where the app looked and what can name another place. */
export function VoiceDetails({ lines }: { lines?: readonly string[] }) {
  return lines?.length ? <details className="vc-details"><summary>Details</summary>{lines.map((l) => <p key={l}>{l}</p>)}</details> : null;
}

export function VoiceCallBody({ compact = false, onOpenSettings, onOpenSetup }: { compact?: boolean; onOpenSettings?: () => void; onOpenSetup?: () => void }) {
  const v = useVoice();
  const { status, call, phase } = v;
  const live = phase === 'live' || phase === 'starting';
  const warmServer = !live && status?.speechServer && status.speechServer.users === 0 ? status.speechServer : undefined;
  // N1: keep the clock ticking while a warm speech server banner is visible after a call ends
  const now = useNow(1000, live || !!warmServer);
  const transcriptRef = useRef<HTMLDivElement>(null);
  useEffect(() => { void v.refresh(); void v.loadDevices(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // voice talk: a call held on the talk path, or one this page is starting there
  const onTalk = call ? call.path === 'talk' : !!v.talk && phase === 'starting';
  const talk = onTalk && (!call || call.mine) ? v.talk : undefined;
  const transcript = mergeTalkLines(call?.transcript ?? [], talk?.lines);
  const lines = transcript.length, lastLine = transcript[lines - 1]?.text;
  useEffect(() => {
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, lastLine]);
  const speaking = useHeld(live && v.out > 0.08, 700);
  const hearing = useHeld(live && !v.muted && v.level > 0.12, 500);

  const [unloading, setUnloading] = useState(false);
  if (!status) return <div className="vc-body"><p className="faint small">{v.statusError ?? 'Reading voice status…'}</p></div>;
  const s = statusLine(call, phase, v.startStage);
  const mine = !call || call.mine;
  // while a call starts, what it waits for now (the service's newest step still under way: the speech server starting, the
  // voice loading, about a minute the first time after the PC starts with audio.cpp), in place of the greeting hint
  const waiting = call?.state === 'starting' ? call.activity.find((a) => a.outcome === 'pending')?.text : undefined;
  const otherCall = call && !call.mine && (call.state === 'live' || call.state === 'starting');
  const blocked = status.blockers.length > 0 && !live;
  const elapsed = call ? Math.max(0, ((call.endedAt ? Date.parse(call.endedAt) : now) - Date.parse(call.startedAt)) / 1000) : 0;
  const callLive = !!call && (call.state === 'live' || call.state === 'starting');
  const lastMinute = callLive && Date.parse(call.endsBy) - now < 60_000;
  const mode: OrbMode = phase === 'starting' ? 'connecting' : phase === 'ending' ? 'ending' : live ? (v.muted ? 'muted' : talk?.state === 'thinking' ? 'thinking' : 'live') : otherCall ? 'elsewhere' : call && (call.state === 'closed' || call.state === 'failed') ? 'ended' : 'idle';
  // under the orb, mic permission prompt or that step in a few words; in full in the feed
  const caption = mode === 'connecting' ? connectingCaption(v.startStage, waiting)
    : mode === 'ending' ? 'Closing the session…'
    : mode === 'muted' ? 'Muted · nothing is captured, the call stays open'
    : mode === 'thinking' ? 'Thinking…'
    : mode === 'live' ? (talk ? talkCaption(talk.state, speaking, hearing) : speaking ? 'Speaking…' : hearing ? 'Hearing you…' : 'Listening…')
    : mode === 'elsewhere' ? `A call is running on ${call!.owner}`
    : mode === 'ended' ? `Ended · ${REASON[call!.closeReason ?? 'ended']}`
    : blocked ? 'Voice is not ready yet' : 'Ready when you are';
  const headline = mode === 'live' || mode === 'thinking' ? 'I’m listening' : mode === 'muted' ? 'You’re muted' : mode === 'elsewhere' ? 'A call is running' : mode === 'connecting' ? connectingHeadline(v.startStage) : mode === 'ended' ? 'Call ended' : 'How can I help you today?';
  const brainName = status.settings.talk.brain.runtime === 'claude' ? 'Claude Code' : status.settings.talk.brain.runtime === 'local' ? 'a local model' : 'Codex';
  const callError = v.error || (call && (call.state === 'failed' || call.closeReason === 'start_failed') ? call.error : undefined);
  const when = new Date(live ? now : Date.now());
  const today = status.usage.today;
  const settings = onOpenSettings;
  const icon = compact ? 18 : 20;

  return (
    <div className={`vc-body${compact ? ' compact' : ''}`}>
      <div className="vc-main">
        <div className="vc-hero">
          <div className="vc-greet">
            <span className="vc-kicker">{greeting(when)}</span>
            <h3>{headline}</h3>
            {!compact ? <p>{onTalk || status.path === 'talk' ? `Talk naturally. Your speech is heard on this PC and answered by ${brainName}.` : 'Talk naturally. This uses your ChatGPT subscription.'} I can check progress, open boards, create tasks and direct agents. You confirm every change.</p> : null}
          </div>
          <div className="vc-when">
            <span className={`vc-state t-${s.tone}`}><span className="vc-dot" aria-hidden />{s.text}{status.simulation ? ' · simulated' : ''}</span>
            <b className={lastMinute ? 'warn' : ''}>{call ? clock(elapsed) : when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</b>
          </div>
        </div>

        <div className={`vc-stage m-${mode}`}>
          <VoiceOrb mode={mode} level={v.level} out={v.out} size={compact ? 250 : 300} />
          <p className={`vc-caption c-${mode}`} aria-live="polite">{caption}</p>
          <VoiceWave active={mode === 'live' || mode === 'muted' || mode === 'thinking'} level={v.level} out={v.out} muted={v.muted} width={compact ? 200 : 240} />
        </div>
        {talk?.note && live ? (
          <p className="vc-note">
            <span>Headphones keep the voice from hearing itself.</span>
            <button className="vc-note-x" onClick={v.dismissTalkNote} aria-label="Dismiss the headphones note" title="Dismiss"><X size={12} /></button>
          </p>
        ) : null}

        {live ? (
          <div className="vc-controls">
            <Round icon={v.muted ? <MicOff size={icon} /> : <Mic size={icon} />} label={v.muted ? 'Unmute' : 'Mute'} kind={v.muted ? 'on' : ''} pressed={v.muted} onClick={() => void v.toggleMute()} title="Mute stops the microphone; the call keeps running" />
            <Round icon={<PhoneOff size={icon + 4} />} label={phase === 'starting' && !call ? 'Cancel' : 'End'} kind="end" onClick={() => void v.end()} title={phase === 'starting' && !call ? 'Cancel starting the call' : 'End call'} />
            <Round icon={<Ban size={icon} />} label="Cancel" onClick={() => void v.cancelRequests()} disabled={phase !== 'live'} title="Cancels the request the voice is working on and any change waiting for confirmation. Agents keep working." />
            {settings ? <Round icon={<Settings2 size={icon} />} label="Settings" onClick={settings} /> : null}
          </div>
        ) : otherCall ? (
          <div className="vc-controls"><Round icon={<PhoneOff size={icon + 4} />} label="End that call" kind="end" onClick={() => void v.end()} /></div>
        ) : (
          <div className="vc-controls">
            {phase === 'ended' && call && !blocked ? <Round icon={<RotateCcw size={icon} />} label="Resume" onClick={() => void v.start(true)} title="A new call that is told how the last one ended" /> : null}
            <Round icon={<Phone size={icon + 4} />} label="Start call" kind="start" onClick={() => void v.start(false)} disabled={blocked || phase === 'ending'} />
            {onOpenSetup ? <Round icon={<AudioLines size={icon} />} label="Voice setup" onClick={onOpenSetup} title="Open Voice setup to choose graphics card, engine, or download models" /> : null}
            {settings ? <Round icon={<Settings2 size={icon} />} label="Voice settings" onClick={settings} title="Open Voice settings" /> : null}
          </div>
        )}

        {call ? (
          <p className="vc-meta">
            {onTalk
              ? <><span title="Voice talk: your speech is heard on this PC, an agent answers and your chosen speech engine speaks.">Voice talk · {clock(call.seconds)}</span><span>Brain: {brainName}</span></>
              : <span title="GPT-Live on your ChatGPT subscription; no per-minute bill. Your plan's own voice allowance applies.">ChatGPT subscription · {clock(call.seconds)}</span>}
            {callLive ? <span>ends by {new Date(call.endsBy).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span> : null}
            {live ? <span className={v.muted ? 'warn' : ''} title={v.micLabel}>{v.muted ? 'microphone muted' : /^No microphone/.test(v.micLabel) ? 'no microphone' : 'microphone on'}</span> : null}
          </p>
        ) : null}

        {!live ? (
          <label className="vc-select">
            <Mic size={14} aria-hidden />
            <span className="sr-only">Microphone</span>
            <select value={v.deviceId} onChange={(e) => v.selectDevice(e.target.value)} title="Microphone for the next call">
              <option value="">Default microphone</option>
              {v.devices.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
            </select>
          </label>
        ) : null}

        {callError ? <p className="vc-error" role="alert">{callError}</p> : null}
        {warmServer ? (
          <div className="vc-server" role="status">
            <p>{speechServerSummary(warmServer, now)}</p>
            <button type="button" className="btn sm" disabled={unloading} onClick={() => { setUnloading(true); void v.unloadSpeech().finally(() => setUnloading(false)); }}>
              {unloading ? 'Unloading…' : 'Unload speech server'}
            </button>
          </div>
        ) : null}
        {blocked ? (
          <div className="vc-blockers">
            {status.blockers.map((b) => <p key={b}>{b}</p>)}
            {!status.worker.ready && status.path !== 'talk' ? <VoiceDetails lines={status.worker.details} /> : null}
            {/* the local brain with no server: Local models' one-press setup, where it already is (a link, not a copy) */}
            {status.needsLocalServer && moduleOn('local-models') && shellNavigator()?.openLocalModels ? <button className="btn sm" onClick={() => shellNavigator()?.openLocalModels?.()}><Cpu size={13} /> Open Local models</button> : null}
            <button className="btn sm" onClick={() => void v.refresh()}><RotateCcw size={13} /> Check again</button>
            {settings ? <button className="btn sm" onClick={settings}><Settings2 size={13} /> Voice settings</button> : null}
          </div>
        ) : null}

        <div className="vc-budget">
          <Meter label="Today" value={today.seconds} max={status.settings.limits.dailyMinutes * 60} text={`${clock(today.seconds)} of ${status.settings.limits.dailyMinutes} min`} />
        </div>
      </div>

      <div className="vc-feed">
        {call && mine && call.pending.length ? (
          <div className="vc-pending" aria-label="Waiting for your confirmation">
            {call.pending.map((p) => (
              <div key={p.id} className={`vc-pend r-${p.risk}`}>
                <span className="vc-pend-tag">{p.spokenAllowed ? 'Needs your OK · say yes, or confirm here' : 'Needs your OK · on screen only'}</span>
                <p>{p.summary}</p>
                <div className="vc-pend-actions">
                  <button className="btn sm primary" onClick={() => void v.decide(p.id, true)}><Check size={13} /> Confirm</button>
                  <button className="btn sm" onClick={() => void v.decide(p.id, false)}><X size={13} /> Decline</button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {transcript.length ? <CopyTranscript lines={transcript} {...(talk ? { talk } : {})} /> : null}
        {transcript.length ? <Transcript lines={transcript} {...(talk ? { talk } : {})} scrollRef={transcriptRef} /> : live ? <p className="faint small vc-empty" role="status">{phase === 'starting' && v.startStage === 'mic' ? (desktop.available ? MIC_WAIT_FEED_DESKTOP : MIC_WAIT_FEED) : waiting ?? 'Speak when you hear the greeting. The conversation appears here.'}</p> : null}

        {call?.activity.length ? (
          <details className="vc-activity" open={!compact}>
            <summary>What Lattice Aspect did <em>{call.activity.length}</em></summary>
            <ul>
              {call.activity.slice(0, compact ? 8 : 40).map((a) => (
                <li key={a.id} className={`o-${a.outcome}`}>
                  <span className="vc-node" aria-hidden>{ACT_ICON[a.outcome] ?? null}</span>
                  <span>{a.text}</span>
                  <time>{new Date(a.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</time>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </div>
  );
}

/** The top bar's call control: shown once voice is on, or while any call runs. A small orb and bars say the mic is live. */
export function VoiceTopControl({ onOpenSettings, onOpenSetup }: { onOpenSettings: () => void; onOpenSetup?: () => void }) {
  const v = useVoice();
  const ref = useRef<HTMLDivElement>(null);
  const live = v.phase === 'live' || v.phase === 'starting';
  const now = useNow(1000, live);
  useEffect(() => {
    void v.refresh();
    const t = window.setInterval(() => { if (!live) void v.refresh(); }, 30_000);
    return () => window.clearInterval(t);
  }, [live]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!v.open) return;
    const on = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) v.setOpen(false); };
    window.addEventListener('pointerdown', on);
    window.addEventListener('keydown', on);
    return () => { window.removeEventListener('pointerdown', on); window.removeEventListener('keydown', on); };
  }, [v.open]); // eslint-disable-line react-hooks/exhaustive-deps
  const otherLive = v.call && !v.call.mine && (v.call.state === 'live' || v.call.state === 'starting');
  if (!v.status?.settings.enabled && !live && !otherLive) return null;
  const tone = live ? (v.muted ? 'muted' : v.phase === 'starting' ? 'starting' : 'live') : otherLive ? 'elsewhere' : 'idle';
  const started = v.call?.liveAt ?? v.call?.startedAt;
  const label = live ? (v.muted ? 'Voice call: microphone muted' : 'Voice call: microphone on') : otherLive ? `A voice call is running on ${v.call!.owner}` : 'Voice: start a call';
  const drive = live && !v.muted ? Math.max(v.level, v.out) : 0;
  return (
    <div className="tb-menu vc-top" ref={ref}>
      <button className={`tb-icon vc-btn t-${tone}`} onClick={() => v.setOpen(!v.open)} aria-haspopup="dialog" aria-expanded={v.open} aria-label={label} title={label} style={{ ['--vc-drive' as string]: drive.toFixed(3) }}>
        {live ? <span className="vc-mini-orb" aria-hidden /> : <Mic />}
        {live ? (
          <span className="vc-eq" aria-hidden>
            {[0.55, 0.85, 1, 0.7, 0.45].map((k, i) => <i key={i} style={{ transform: `scaleY(${0.2 + Math.min(1, drive * 1.6) * k * 0.8})` }} />)}
          </span>
        ) : null}
        {live && started ? <span className="vc-elapsed">{clock((now - Date.parse(started)) / 1000)}</span> : null}
      </button>
      {v.open ? (
        <div className="tb-pop vc-pop" role="dialog" aria-label="Voice call">
          <VoiceCallBody compact onOpenSettings={() => { v.setOpen(false); onOpenSettings(); }} {...(onOpenSetup ? { onOpenSetup: () => { v.setOpen(false); onOpenSetup(); } } : {})} />
        </div>
      ) : null}
    </div>
  );
}
