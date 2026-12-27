import { Check, Mic, MicOff, PhoneOff, Settings2, X } from 'lucide-react';
import { useVoice } from './store';
import { VoiceOrb, VoiceWave, type OrbMode } from './VoiceOrb';
import { Round, clock, connectingCaption, talkCaption, useHeld, useNow } from './VoiceCall';
import './voice.css';

/**
 * The voice dock (2026-10-30, the workspace frame, from the reference Aura showed the owner): while a call of this page is
 * connecting, live or closing, a bar under the panels with the call's orb, what it is doing, the waveform, the time and
 * the minutes used, Mute, the red End, and the call's own controls (transcript, devices, settings) behind
 * Call. A change waiting for confirmation shows here too, with Confirm and Decline: the same decisions as the call's
 * own window (store.ts decide). It never starts a call; with no call it is not there.
 */
export function VoiceDock() {
  const v = useVoice();
  const { call, phase } = v;
  const mine = !call || call.mine;
  const shown = mine && (phase === 'starting' || phase === 'live' || phase === 'ending');
  const now = useNow(1000, shown);
  const speaking = useHeld(shown && v.out > 0.08, 700);
  const hearing = useHeld(shown && !v.muted && v.level > 0.12, 500);
  if (!shown) return null;
  // voice talk: the call's own state from its socket (store.ts TalkView)
  const talk = (call ? call.path === 'talk' : phase === 'starting') ? v.talk : undefined;
  const waiting = call?.state === 'starting' ? call.activity.find((a) => a.outcome === 'pending')?.text : undefined;
  const mode: OrbMode = phase === 'starting' ? 'connecting' : phase === 'ending' ? 'ending' : v.muted ? 'muted' : talk?.state === 'thinking' ? 'thinking' : 'live';
  const caption = mode === 'connecting' ? connectingCaption(v.startStage, waiting) : mode === 'ending' ? 'Closing the session…' : mode === 'muted' ? 'Muted' : mode === 'thinking' ? 'Thinking…' : talk ? talkCaption(talk.state, speaking, hearing) : speaking ? 'Speaking…' : hearing ? 'Hearing you…' : 'Listening…';
  const started = call?.liveAt ?? call?.startedAt;
  const elapsed = started ? Math.max(0, (now - Date.parse(started)) / 1000) : 0;
  const pending = call?.pending ?? [];
  const first = pending[0];
  return (
    <section className={`fr-voice m-${mode}`} aria-label="Voice call">
      <VoiceOrb mode={mode} level={v.level} out={v.out} size={74} />
      <div className="fr-voice-state">
        <b><i className={`t-${mode}`} aria-hidden />{caption}</b>
        <VoiceWave active={mode === 'live' || mode === 'muted' || mode === 'thinking'} level={v.level} out={v.out} muted={v.muted} width={190} height={26} />
        <span>{clock(elapsed)}</span>
      </div>
      <div className="fr-voice-ctl vc-controls">
        <Round icon={v.muted ? <MicOff size={18} /> : <Mic size={18} />} label={v.muted ? 'Unmute' : 'Mute'} kind={v.muted ? 'on' : ''} pressed={v.muted} onClick={() => void v.toggleMute()} title="Mute stops the microphone. The call stays open." />
        <Round icon={<PhoneOff size={22} />} label={phase === 'starting' && !call ? 'Cancel' : 'End'} kind="end" onClick={() => void v.end()} title={phase === 'starting' && !call ? 'Cancel starting the call' : 'End call'} />
        <Round icon={<Settings2 size={18} />} label="Call" onClick={() => v.setOpen(true)} title="The call's own window: transcript, devices, limits and settings" />
      </div>
      {first ? (
        <div className="fr-voice-confirm" role="group" aria-label="Waiting for your confirmation">
          <p>{first.summary}<span>{first.spokenAllowed ? 'Waiting for your yes, spoken or here' : 'Confirm on screen only'}{pending.length > 1 ? ` · ${pending.length - 1} more in the call window` : ''}</span></p>
          <div>
            <button className="btn sm primary" onClick={() => void v.decide(first.id, true)}><Check size={13} /> Confirm</button>
            <button className="btn sm" onClick={() => void v.decide(first.id, false)}><X size={13} /> Decline</button>
          </div>
        </div>
      ) : <span />}
    </section>
  );
}
